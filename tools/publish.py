"""Derived-content publisher. Never reads or writes the learning master model.
All private runtime state must stay outside the public app source tree (or in .local/).
"""
from __future__ import annotations
import argparse
import asyncio
import base64
import copy
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from content_contract import (
    IMAGE_ID, MAX_IMAGE_BYTES, check_files, image_suffix, safe_path,
    utf16_length, valid_image_bytes, validate_manifest, validate_transition,
)

SUBJECTS = {'politics', 'english', 'math', 'environment'}
PUBLIC_ROOT = Path(__file__).resolve().parents[1]
PUBLISHED_ASSET = re.compile(r'assets/[a-f0-9]{2}/[a-f0-9]{64}\.(?:md|txt|mp3|png|jpg|jpeg|webp)')
IMAGE_REFERENCE = re.compile(r'!\[[^\]\r\n]*\]\(<?card-image/([a-z0-9][a-z0-9_-]{0,63})(?=[\s)>])')

def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

def canonical(data) -> bytes:
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')

def load(path: Path):
    return json.loads(path.read_text(encoding='utf-8-sig'))

def atomic(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.read_bytes() == data:
        return
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        temp.write_bytes(data)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)

def configured(args):
    path = Path(args.config or os.environ.get('STUDY_PUBLISH_CONFIG', '.local/publisher.config.json')).resolve()
    c = load(path)
    for key in ['content_repo', 'queue_dir']:
        c[key] = (path.parent / c[key]).resolve()
    # Do not let a public app commit capture private contents accidentally.
    repo = c['content_repo']
    if repo == PUBLIC_ROOT or (repo.is_relative_to(PUBLIC_ROOT) and not repo.is_relative_to(PUBLIC_ROOT / '.local')):
        raise ValueError('Private content_repo must be outside app source or under ignored .local/')
    return c

def validate(job):
    if not isinstance(job, dict) or type(job.get('schema_version')) not in (int, float) or job.get('schema_version') != 1:
        raise ValueError('schema_version must be 1')
    for key in ['module_id', 'module_title', 'knowledge_id', 'title', 'chapter']:
        if not isinstance(job.get(key), str) or not 0 < utf16_length(job[key]) < 500:
            raise ValueError('Missing or invalid field: ' + key)
    if not isinstance(job.get('subject'), str) or job['subject'] not in SUBJECTS:
        raise ValueError('Unknown subject')
    source = job.get('source_node_id')
    if source is not None:
        prefix = {'politics': 'POL-', 'environment': 'ENV-'}.get(job['subject'], '')
        if not isinstance(source, str) or not 0 < utf16_length(source) < 200 or (prefix and not source.startswith(prefix)):
            raise ValueError('source_node_id must identify the original teaching node of this subject')
        if job['knowledge_id'] != source and not re.fullmatch(re.escape(source) + r'-K[0-9]{2,}', job['knowledge_id']):
            raise ValueError('knowledge_id must retain source_node_id or use its stable -K01 style child ID')
    elif re.search(r'-K[0-9]+$', job['knowledge_id']):
        raise ValueError('Derived child IDs require source_node_id')
    if 'learning_state' in job and (not isinstance(job['learning_state'], str) or not 0 < utf16_length(job['learning_state']) <= 160):
        actual = utf16_length(job['learning_state']) if isinstance(job['learning_state'], str) else 'non-string'
        raise ValueError(f"{job['subject']}/{job['knowledge_id']}: learning_state length {actual}; expected 1-160 UTF-16 units; put detailed notes in source_note")
    if 'source_notes' in job:
        raise ValueError('Use source_note (singular), as required by this publisher')
    if not isinstance(job.get('order', 0), (int, float)) or isinstance(job.get('order', 0), bool) or not math.isfinite(job.get('order', 0)):
        raise ValueError('order must be numeric')
    if job.get('operation', 'upsert') not in ['upsert', 'archive', 'delete']:
        raise ValueError('operation must be upsert/archive/delete')
    if job.get('change', 'minor') not in ['minor', 'substantive']:
        raise ValueError('change must be minor/substantive')
    if 'expected_content_hash' in job and (not isinstance(job['expected_content_hash'], str) or not re.fullmatch(r'[a-f0-9]{64}', job['expected_content_hash'])):
        raise ValueError('Invalid expected_content_hash')
    if job.get('operation', 'upsert') == 'upsert':
        if job.get('confirmed_learned') is not True or not isinstance(job.get('source_note'), str) or not 0 < len(job['source_note']) <= 4000:
            raise ValueError('Only confirmed learned material with source_note may be published')
        if not isinstance(job.get('reading_content'), str) or not job['reading_content'].strip():
            raise ValueError('reading_content required')
        images = job.get('images', [])
        if not isinstance(images, list) or len(images) > 6:
            raise ValueError('images must be an array with at most 6 attachments')
        ids = set()
        refs = set(IMAGE_REFERENCE.findall(job['reading_content']))
        if len(refs) > 6:
            raise ValueError('A card may reference at most 6 attached images')
        for image in images:
            if (not isinstance(image, dict) or set(image) != {'id', 'file'} or
                not isinstance(image['id'], str) or not IMAGE_ID.fullmatch(image['id']) or
                not safe_path(image['file']) or not image_suffix(image['file'])):
                raise ValueError('Image requires a valid id and a relative PNG/JPEG/WebP file')
            if image['id'] in ids:
                raise ValueError('Duplicate image id: ' + image['id'])
            if image['id'] not in refs:
                raise ValueError('Image is missing a Markdown reference: card-image/' + image['id'])
            ids.add(image['id'])
        listening = job.get('listening_content', '')
        if not isinstance(listening, str):
            raise ValueError('listening_content must be plain text')
        if listening and (re.search(r'\$|```|\\(?:frac|sqrt|begin)\b|^\s*#{1,6}\s|\|.*\|', listening, re.M)):
            raise ValueError('Listening text contains formula/table/Markdown; rewrite for listening or leave empty')
        if len(job['reading_content']) > 300000 or len(listening) > 50000:
            raise ValueError('Split this content into smaller derived units')
        overrides = job.get('tts', {})
        if not isinstance(overrides, dict) or set(overrides) - {'voice', 'rate'} or any(not isinstance(v, str) or not 0 < len(v) <= 128 for v in overrides.values()):
            raise ValueError('Jobs may override voice/rate only, using short string values')
    elif 'images' in job:
        raise ValueError('Images may only be supplied when publishing card content')
    return job

def payload_items(payload):
    if isinstance(payload, dict) and 'items' in payload:
        if type(payload.get('schema_version')) not in (int, float) or payload.get('schema_version') != 1 or not isinstance(payload['items'], list) or not 1 <= len(payload['items']) <= 100:
            raise ValueError('A v1 batch must contain 1-100 items')
        items = payload['items']
    else:
        items = [payload]
    seen = set()
    for item in items:
        validate(item)
        key = (item['subject'], item['knowledge_id'])
        if key in seen:
            raise ValueError('Duplicate knowledge_id in one batch')
        seen.add(key)
    return items

def ensure_enabled(c, items):
    enabled = c.get('enabled_subjects', sorted(SUBJECTS))
    if not isinstance(enabled, list) or set(enabled) - SUBJECTS:
        raise ValueError('enabled_subjects must list supported subject names')
    if any(item['subject'] not in enabled for item in items):
        raise ValueError('This subject is disabled for new submissions; existing published materials are preserved')

def enqueue(c, payload, input_dir=None):
    items = payload_items(payload)
    ensure_enabled(c, items)
    jid = f'{time.time_ns()}-{uuid.uuid4().hex}'
    queued = []
    total = 0
    for i, item in enumerate(items):
        job = dict(item, job_id=f'{jid}-{i}')
        if '_image_data' in job:
            raise ValueError('Use images[].file to submit image attachments')
        if job.get('images'):
            if input_dir is None:
                raise ValueError('Image file paths need a submission directory')
            root = Path(input_dir).resolve()
            job['_image_data'] = {}
            for image in job['images']:
                path = (root / image['file']).resolve()
                if not path.is_relative_to(root) or not path.is_file():
                    raise ValueError('Image file missing or outside the submission directory: ' + image['file'])
                with path.open('rb') as source:
                    data = source.read(MAX_IMAGE_BYTES + 1)
                if not valid_image_bytes(data, image_suffix(image['file'])):
                    raise ValueError('Expected a valid PNG/JPEG/WebP image up to 5 MiB: ' + image['file'])
                total += len(data)
                if total > 32 * 1024 * 1024:
                    raise ValueError('Images exceed 32 MiB per batch; submit smaller batches')
                job['_image_data'][image['id']] = base64.b64encode(data).decode('ascii')
        queued.append(job)
    # A complete lesson batch enters the queue with one atomic rename.
    job = {'schema_version': 1, 'job_id': jid, 'items': queued}
    atomic(c['queue_dir'] / 'pending' / (jid + '.json'), canonical(job))
    return jid

class PublisherBusy(ValueError):
    pass

@contextmanager
def lock(c, wait_seconds=0):
    path = c['queue_dir'] / 'worker.lock'
    path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise PublisherBusy('Another publisher owns worker.lock; submission stays queued. Never delete a live worker lock') from None
            time.sleep(min(.2, max(0, deadline - time.monotonic())))
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(str(os.getpid()))
        yield
    finally:
        path.unlink(missing_ok=True)

class TTS:
    """Replace this adapter or use command adapter; output must be real MP3."""
    async def generate(self, text, target, options):
        engine = options.get('engine', 'edge')
        if engine == 'command':
            # argv, never shell. The local configured command receives text on stdin.
            argv = [arg.replace('{output}', str(target)) for arg in options['command']]
            result = subprocess.run(argv, input=text.encode('utf-8'), capture_output=True, shell=False)
            if result.returncode:
                raise ValueError('Configured TTS command failed; engine output suppressed for privacy')
        elif engine == 'edge':
            try:
                import edge_tts
            except ImportError:
                raise ValueError('Install tools/requirements.txt in the publisher virtual environment') from None
            for attempt in range(3):
                try:
                    await asyncio.wait_for(edge_tts.Communicate(text, options.get('voice', 'zh-CN-XiaoxiaoNeural'), rate=options.get('rate', '+0%')).save(str(target)), timeout=120)
                    break
                except Exception:
                    target.unlink(missing_ok=True)
                    if attempt == 2:
                        raise ValueError('Edge TTS failed after 3 attempts; job retained, retry later or replace engine') from None
                    await asyncio.sleep(2 ** attempt)
        else:
            raise ValueError('Unknown TTS engine')
        if not target.exists() or target.stat().st_size < 128:
            raise ValueError('TTS produced no audio')
        signature = target.read_bytes()[:3]
        if signature != b'ID3' and not (signature[0] == 255 and signature[1] & 224 == 224):
            raise ValueError('TTS output is not an MP3')

def asset(repo: Path, data: bytes, suffix: str):
    sha = digest(data)
    path = f'assets/{sha[:2]}/{sha}.{suffix}'
    atomic(repo / path, data)
    return path, sha

def card_images(repo, job, existing, reading):
    refs = set(IMAGE_REFERENCE.findall(reading))
    images = {image['id']: image for image in (existing or {}).get('images', [])}
    for image in job.get('images', []):
        key = image['id']
        data = base64.b64decode(job.get('_image_data', {}).get(key, ''), validate=True)
        suffix = image_suffix(image['file'])
        if not valid_image_bytes(data, suffix):
            raise ValueError('Missing or invalid queued image: ' + key)
        path, sha = asset(repo, data, 'jpg' if suffix == 'jpeg' else suffix)
        images[key] = {'id': key, 'path': path, 'hash': sha}
    if refs - images.keys():
        raise ValueError('Markdown images are missing attachments: ' + ', '.join(sorted(refs - images.keys())))
    return [images[key] for key in sorted(refs)]

async def apply_job(c, manifest, job, tts=None):
    validate(job)
    jobs = manifest.setdefault('applied_jobs', [])
    if job['job_id'] in jobs:
        return
    existing = next((e for e in manifest['items'] if (e['subject'], e['knowledge_id']) == (job['subject'], job['knowledge_id'])), None)
    if existing:
        if existing['module_id'] != job['module_id']:
            raise ValueError('Stable module_id changed; keep original ID')
        if existing.get('source_node_id') and job.get('source_node_id', existing['source_node_id']) != existing['source_node_id']:
            raise ValueError('Stable source_node_id changed; keep its original teaching-node mapping')
        if job.get('operation', 'upsert') == 'upsert' and 'change' not in job:
            raise ValueError('Existing content requires explicit change: minor or substantive')
        if job.get('expected_content_hash') != existing['content_hash']:
            raise ValueError('Concurrent/stale edit: re-read current manifest and explicitly merge before re-enqueue')
    elif job.get('expected_content_hash'):
        raise ValueError('Expected existing item is missing')
    operation = job.get('operation', 'upsert')
    if operation != 'upsert':
        if not existing:
            raise ValueError('Cannot archive/delete missing item')
        existing['status'] = 'archived' if operation == 'archive' else 'deleted'
        existing['content_hash'] = digest(canonical({k:v for k,v in existing.items() if k!='content_hash'}))
        jobs.append(job['job_id'])
        return
    repo = c['content_repo']
    entry = {key:job[key] for key in ['schema_version', 'subject', 'module_id', 'module_title', 'chapter', 'knowledge_id', 'title', 'source_note']}
    for key in ['source_node_id', 'learning_state']:
        if key in job:
            entry[key] = job[key]
        elif existing and key in existing:
            entry[key] = existing[key]
    entry.update(status='active', order=job.get('order', 0), learning_revision=(existing or {}).get('learning_revision', 1))
    reading = job['reading_content'].replace('\r\n', '\n').strip() + '\n'
    images = card_images(repo, job, existing, reading)
    if images:
        entry['images'] = images
    entry['reading_path'], entry['reading_hash'] = asset(repo, reading.encode('utf-8'), 'md')
    listening = job.get('listening_content', '').replace('\r\n', '\n').strip()
    if listening:
        entry['listening_path'], entry['listening_hash'] = asset(repo, (listening + '\n').encode('utf-8'), 'txt')
        overrides = job.get('tts', {})
        if not isinstance(overrides, dict) or set(overrides) - {'voice', 'rate'}:
            raise ValueError('Jobs may override voice/rate only; engine commands belong in trusted config')
        opts = {**c.get('tts', {}), **overrides}
        audio_signature = digest(canonical({'text':listening,'tts':opts}))
        if existing and existing.get('audio_signature') == audio_signature and any((root / existing['audio_path']).exists() for root in [repo, c.get('_existing_repo', repo)]):
            entry.update({k:existing[k] for k in ['audio_path', 'audio_hash', 'audio_signature']})
        else:
            temp = c['queue_dir'] / ('audio-' + uuid.uuid4().hex + '.mp3')
            try:
                await (tts or TTS()).generate(listening, temp, opts)
                entry['audio_path'], entry['audio_hash'] = asset(repo, temp.read_bytes(), 'mp3')
                entry['audio_signature'] = audio_signature
            finally:
                temp.unlink(missing_ok=True)
    if existing and job.get('change') == 'substantive' and any(
        existing.get(key) != entry.get(key) for key in ('reading_hash', 'listening_hash', 'images')
    ):
        entry['learning_revision'] += 1
    entry['content_hash'] = digest(canonical(entry))
    if existing:
        manifest['items'][manifest['items'].index(existing)] = entry
    else:
        manifest['items'].append(entry)
    jobs.append(job['job_id'])

def write_manifest(c, manifest):
    # Immutable content hashes refer to exact bytes, including LF line endings.
    atomic(c['content_repo'] / '.gitattributes', b'assets/** -text\nmanifest.json -text\n')
    manifest['items'].sort(key=lambda e: (e['subject'],e.get('order',0),e['knowledge_id']))
    manifest['revision'] = digest(canonical(manifest['items']))
    from datetime import datetime, timezone
    manifest['generated_at'] = datetime.now(timezone.utc).isoformat()
    validate_manifest(manifest)
    atomic(c['content_repo'] / 'manifest.json', canonical(manifest))

def git(c, *args, preserve=False):
    result = subprocess.run(['git', '-C', str(c['content_repo']), *args], capture_output=True, text=True, encoding='utf-8', errors='replace', shell=False)
    if result.returncode:
        raise ValueError('Git operation failed ('+args[0]+'); inspect locally. Credentials/remote output suppressed')
    return result.stdout if preserve else result.stdout.strip()

def check_remote(c):
    remote = git(c, 'remote', 'get-url', 'origin')
    if '@' in remote and remote.startswith('http'):
        raise ValueError('Do not put credentials in remote URLs; use Git Credential Manager')
    expected = c.get('expected_remote')
    if expected and remote.rstrip('/').removesuffix('.git') != expected.rstrip('/').removesuffix('.git'):
        raise ValueError('Private checkout origin differs from expected_remote; stop before publishing')
    if c.get('require_private', False):
        match = re.fullmatch(r'https://github\.com/([\w.-]+)/([\w.-]+?)(?:\.git)?', remote)
        if not match:
            raise ValueError('Privacy verification requires a normal HTTPS GitHub origin URL')
        from github_setup import api
        owner, repo = match.groups()
        if api(owner, f'/repos/{owner}/{repo}').get('private') is not True:
            raise ValueError('Content repository is not confirmed private; nothing was uploaded')

def dirty_paths(c):
    return {line[3:].strip('"') for line in git(c, 'status', '--porcelain', '--untracked-files=all', preserve=True).splitlines()}

def staged_files(stage, manifest):
    files = ['.gitattributes', 'manifest.json']
    for item in manifest['items']:
        names = [item.get(kind + '_path') for kind in ['reading', 'listening', 'audio']]
        names.extend(image['path'] for image in item.get('images', []))
        for name in names:
            if name and PUBLISHED_ASSET.fullmatch(name) and (stage / name).is_file():
                files.append(name)
    return sorted(set(files))

def copy_stage(c, stage, files):
    for name in files:
        if name not in ['manifest.json', '.gitattributes']:
            atomic(c['content_repo'] / name, (stage / name).read_bytes())
    atomic(c['content_repo'] / '.gitattributes', (stage / '.gitattributes').read_bytes())
    atomic(c['content_repo'] / 'manifest.json', (stage / 'manifest.json').read_bytes())

def archive_jobs(c, names, published=False, reports=None):
    done = c['queue_dir'] / 'done'
    done.mkdir(parents=True, exist_ok=True)
    for name in names:
        pending = c['queue_dir'] / 'pending' / name
        if pending.exists():
            os.replace(pending, done / name)
        atomic(c['queue_dir'] / 'receipts' / name, canonical({'state': 'published' if published else 'processed', **(reports or {}).get(name, {})}))
        (c['queue_dir'] / 'errors' / name).unlink(missing_ok=True)

def remove_stage(c, stage):
    stage, queue = stage.resolve(), c['queue_dir'].resolve()
    if stage.parent != queue or not stage.name.startswith('stage-'):
        raise ValueError('Refusing to clean a staging path outside the publisher queue')
    shutil.rmtree(stage)

def manifest_at(c, ref):
    if not git(c, 'ls-tree', '--name-only', ref, '--', 'manifest.json'):
        return {'items': []}
    return json.loads(git(c, 'show', ref + ':manifest.json'))

def guard_remote_transition(c, candidate, scope=None):
    # Local locks do not cover another computer or an API publisher.
    git(c, 'fetch', 'origin')
    validate_transition(manifest_at(c, '@{upstream}'), candidate, scope)

def finish_transaction(c):
    marker = c['queue_dir'] / 'transaction.json'
    transaction = load(marker)
    stage = (c['queue_dir'] / transaction['stage']).resolve()
    if stage.parent != c['queue_dir'].resolve() or not stage.name.startswith('stage-'):
        raise ValueError('Invalid saved publisher transaction path')
    files = transaction['files']
    if any(name not in ['.gitattributes', 'manifest.json'] and not PUBLISHED_ASSET.fullmatch(name) for name in files):
        raise ValueError('Invalid saved publisher asset path')
    if any(not re.fullmatch(r'[\w-]+\.json', name) for name in transaction['pending']):
        raise ValueError('Invalid saved publisher queue path')
    if dirty_paths(c) - set(files):
        raise ValueError('Unrelated edits in private checkout; saved publishing transaction retained')
    head = git(c, 'rev-parse', 'HEAD')
    if head != transaction['base_head']:
        # Recover a crash after our commit, without accepting unrelated commits.
        if git(c, 'rev-parse', 'HEAD^') != transaction['base_head'] or set(git(c, 'diff', '--name-only', transaction['base_head'], head).splitlines()) - set(files):
            raise ValueError('Git history changed during publication; inspect before retrying')
        if git(c, 'show', 'HEAD:manifest.json') != (stage / 'manifest.json').read_text(encoding='utf-8').strip():
            raise ValueError('Saved transaction does not match the current Git commit')
    candidate = load(stage / 'manifest.json')
    scope = transaction.get('scope')
    if scope is None:
        # Older interrupted transactions retain their original base commit.
        scope = validate_transition(manifest_at(c, transaction['base_head']), candidate)
    guard_remote_transition(c, candidate, {tuple(key) for key in scope})
    copy_stage(c, stage, files)
    git(c, 'add', '--', *files)
    if git(c, 'diff', '--cached', '--name-only'):
        git(c, 'commit', '-m', 'Publish derived study materials')
    git(c, 'push')  # A rejected push retains the transaction; never force or auto-rebase.
    archive_jobs(c, transaction['pending'], published=True, reports=transaction.get('reports'))
    marker.unlink()
    remove_stage(c, stage)

async def process(c, push=False, wait_seconds=0):
    if push and not c.get('allow_push', False):
        raise ValueError('Set allow_push=true only after user authorizes this private repository')
    c['_errors'] = []
    c['_report'] = {'added': 0, 'updated': 0, 'published_items': 0}
    with lock(c, wait_seconds):
        marker = c['queue_dir'] / 'transaction.json'
        if marker.exists():
            if not push:
                raise ValueError('A previous push needs recovery; run process --push with the same config')
            check_remote(c)
            finish_transaction(c)
        if push:
            check_remote(c)
            if git(c, 'status', '--porcelain'):
                raise ValueError('Private checkout has unrelated uncommitted edits; nothing was changed')
            git(c, 'pull', '--ff-only')
        path = c['content_repo'] / 'manifest.json'
        manifest = load(path) if path.exists() else {'schema_version':1,'items':[],'applied_jobs':[]}
        attempted = set()
        # Drain work arriving while TTS runs, instead of taking a single queue snapshot.
        while True:
            pending = [p for p in sorted((c['queue_dir'] / 'pending').glob('*.json')) if p.name not in attempted]
            if not pending:
                break
            stage = Path(tempfile.mkdtemp(prefix='stage-', dir=c['queue_dir']))
            stage_config = {**c, 'content_repo': stage, '_existing_repo': c['content_repo']}
            baseline = copy.deepcopy(manifest)
            scope = set()
            successful = []
            reports = {}
            try:
                for job_path in pending:
                    attempted.add(job_path.name)
                    try:
                        payload = load(job_path)
                        items = payload_items(payload)
                        ensure_enabled(c, items)
                        trial = copy.deepcopy(manifest)
                        for i, item in enumerate(items):
                            item = dict(item, job_id=item.get('job_id', f"{payload['job_id']}-{i}"))
                            await apply_job(stage_config, trial, item)
                        before = {(e['subject'], e['knowledge_id']): e for e in manifest['items']}
                        counts = {'added': 0, 'updated': 0, 'items': len(items)}
                        for item in trial['items']:
                            old = before.get((item['subject'], item['knowledge_id']))
                            if not old:
                                c['_report']['added'] += 1
                                counts['added'] += 1
                            elif old['content_hash'] != item['content_hash']:
                                c['_report']['updated'] += 1
                                counts['updated'] += 1
                        manifest = trial
                        scope.update((item['subject'], item['knowledge_id']) for item in items)
                        successful.append(job_path.name)
                        reports[job_path.name] = counts
                        c['_report']['published_items'] += len(items)
                    except (ValueError, OSError, KeyError, json.JSONDecodeError) as error:
                        message = str(error) if isinstance(error, ValueError) else type(error).__name__
                        c['_errors'].append({'job': job_path.stem, 'error': message})
                        atomic(c['queue_dir'] / 'errors' / job_path.name, canonical({'error': message}))
                if successful:
                    write_manifest(stage_config, manifest)
                    validate_transition(baseline, manifest, scope)
                    files = staged_files(stage, manifest)
                    if push:
                        atomic(marker, canonical({'stage': stage.name, 'files': files, 'pending': successful, 'reports': reports, 'scope': sorted(scope), 'base_head': git(c, 'rev-parse', 'HEAD')}))
                        finish_transaction(c)
                    else:
                        copy_stage(c, stage, files)
                        archive_jobs(c, successful, reports=reports)
            finally:
                if stage.exists() and not marker.exists():
                    remove_stage(c, stage)
        # Also preserve the maintenance route: local generate -> user-reviewed commit -> push.
        if push and git(c, 'rev-list', '--count', '@{upstream}..HEAD') != '0':
            guard_remote_transition(c, load(c['content_repo'] / 'manifest.json'))
            git(c, 'push')
        return c['_report']['published_items']

def job_status(c, jid):
    if not re.fullmatch(r'[\w-]+', jid):
        raise ValueError('Invalid job ID')
    receipt = c['queue_dir'] / 'receipts' / (jid + '.json')
    if receipt.exists():
        return load(receipt)['state']
    if (c['queue_dir'] / 'done' / (jid + '.json')).exists():
        return 'processed'
    return 'pending'

def merge_chapter(c, subject, module, chapter, output):
    """Create a single MP3 + cue JSON for iOS testing. Never modifies node IDs."""
    manifest = load(c['content_repo'] / 'manifest.json')
    items = sorted([e for e in manifest['items'] if e['subject']==subject and e['module_id']==module and e['chapter']==chapter and e['status']=='active' and e.get('audio_path')], key=lambda e:e.get('order',0))
    if not items:
        raise ValueError('Chapter has no audio')
    ffmpeg = c.get('ffmpeg', 'ffmpeg')
    ffprobe = c.get('ffprobe', 'ffprobe')
    output = Path(output).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    cues, offset = [], 0.0
    for item in items:
        path = (c['content_repo'] / item['audio_path']).resolve()
        result = subprocess.run([ffprobe,'-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',str(path)],capture_output=True,text=True,check=True)
        duration = float(result.stdout)
        cues.append({'subject':subject,'knowledge_id':item['knowledge_id'],'start':offset,'duration':duration})
        offset += duration
    # Concatenate via input protocol; all inputs are generated hash paths, never user-supplied expressions.
    sources = '|'.join(str((c['content_repo']/e['audio_path']).resolve()) for e in items)
    subprocess.run([ffmpeg,'-v','error','-y','-i','concat:'+sources,'-c:a','copy',str(output)],check=True,capture_output=True)
    atomic(output.with_suffix('.cues.json'),canonical({'schema_version':1,'cues':cues,'audio_hash':digest(output.read_bytes())}))

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',help='Local publisher config; or STUDY_PUBLISH_CONFIG')
    commands = parser.add_subparsers(dest='command',required=True)
    q = commands.add_parser('enqueue');q.add_argument('input',type=Path)
    p = commands.add_parser('process');p.add_argument('--push',action='store_true');p.add_argument('--wait',type=float,default=0)
    s = commands.add_parser('submit');s.add_argument('input',type=Path);s.add_argument('--push',action='store_true');s.add_argument('--wait',type=float,default=120)
    status = commands.add_parser('status');status.add_argument('job_id')
    catalog = commands.add_parser('catalog');catalog.add_argument('--subject',required=True,choices=sorted(SUBJECTS));catalog.add_argument('--node')
    check = commands.add_parser('check-manifest',help='Read-only preflight; no config, TTS or Git login needed')
    check.add_argument('manifest',type=Path);check.add_argument('--base',type=Path)
    check.add_argument('--change',action='append',default=[]);check.add_argument('--root',type=Path)
    commands.add_parser('init')
    m = commands.add_parser('merge-chapter');m.add_argument('--subject',required=True,choices=sorted(SUBJECTS));m.add_argument('--module',required=True);m.add_argument('--chapter',required=True);m.add_argument('--output',required=True)
    args = parser.parse_args()
    try:
        if args.command=='check-manifest':
            print(json.dumps(check_files(args.manifest,args.base,args.change,args.root),ensure_ascii=False))
            return 0
        c = configured(args)
        if args.command=='init':
            c['content_repo'].mkdir(parents=True,exist_ok=True)
            atomic(c['content_repo'] / '.gitattributes', b'assets/** -text\nmanifest.json -text\n')
            if not (c['content_repo']/'manifest.json').exists():
                write_manifest(c,{'schema_version':1,'items':[],'applied_jobs':[]})
            print('Private content layout ready; no master model was read or changed.')
        elif args.command=='enqueue':
            print('Queued:',enqueue(c,load(args.input),args.input.parent))
        elif args.command=='submit':
            if not 0 <= args.wait <= 600:
                raise ValueError('--wait must be between 0 and 600 seconds')
            jid = enqueue(c, load(args.input), args.input.parent)
            print(json.dumps({'job_id': jid, 'state': 'pending'}), flush=True)
            try:
                asyncio.run(process(c, args.push, args.wait))
            except PublisherBusy:
                print(json.dumps({'job_id': jid, 'state': 'pending', 'reason': 'publisher_busy'}))
                return 0
            receipt = c['queue_dir'] / 'receipts' / (jid + '.json')
            print(json.dumps({'job_id': jid, 'state': job_status(c, jid), **(load(receipt) if receipt.exists() else {}), 'errors': c['_errors']}, ensure_ascii=False))
            return 1 if c['_errors'] else 0
        elif args.command=='process':
            if not 0 <= args.wait <= 600:
                raise ValueError('--wait must be between 0 and 600 seconds')
            asyncio.run(process(c,args.push,args.wait))
            print(json.dumps({**c['_report'], 'errors': c['_errors']}, ensure_ascii=False))
            return 1 if c['_errors'] else 0
        elif args.command=='status':
            error = c['queue_dir'] / 'errors' / (args.job_id + '.json')
            state = job_status(c, args.job_id)
            print(json.dumps({'job_id': args.job_id, 'state': state, 'error': load(error)['error'] if error.exists() else None}, ensure_ascii=False))
        elif args.command=='catalog':
            path = c['content_repo'] / 'manifest.json'
            items = load(path)['items'] if path.exists() else []
            selected = [e for e in items if e['subject'] == args.subject and (not args.node or e.get('source_node_id', e['knowledge_id']) == args.node)]
            print(json.dumps([{k: e.get(k) for k in ['subject','module_id','source_node_id','knowledge_id','title','reading_path','listening_path','images','learning_state','status','content_hash']} for e in selected], ensure_ascii=False, indent=2))
        elif args.command=='merge-chapter':
            with lock(c):
                merge_chapter(c,args.subject,args.module,args.chapter,args.output)
            print('Chapter MP3 and cue JSON created. Import/play manually for iPhone comparison testing.')
    except (ValueError,OSError,KeyError,json.JSONDecodeError,subprocess.SubprocessError) as error:
        print('Publish stopped:',str(error) if isinstance(error,ValueError) else type(error).__name__,file=sys.stderr)
        return 1
    return 0

if __name__=='__main__':
    sys.exit(main())
