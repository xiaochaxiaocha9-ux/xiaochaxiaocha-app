import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { memo, useEffect, useState } from "react";
import { cachedImage } from "./db";
import type { CardImage } from "./domain";

interface Node {
  type: string;
  value?: string;
  children?: Node[];
  data?: { hName: string; hProperties: { className: string } };
}
// A formula may be an mdast math block or the only inlineMath in its paragraph.
function isFormulaBlock(node: Node): boolean {
  return node.type === "math" ||
    (node.type === "paragraph" && node.children?.length === 1 &&
      node.children[0].type === "inlineMath");
}
function blockMarker(node: Node): "{{" | "}}" | undefined {
  if (node.type !== "paragraph" || node.children?.length !== 1 ||
      node.children[0].type !== "text") return;
  const value = node.children[0].value?.trim();
  return value === "{{" || value === "}}" ? value : undefined;
}
/** Only an explicit standalone marker + exactly one formula + standalone closer.
 * Malformed/nested groups stay visible; no automatic hiding of unmarked formulas.
 */
function maskFormulaBlocks(tree: Node) {
  if (tree.type !== "root" || !tree.children) return;
  const input = tree.children;
  const result: Node[] = [];
  for (let i = 0; i < input.length;) {
    if (blockMarker(input[i]) !== "{{") { result.push(input[i++]); continue; }
    let depth = 1;
    let end = i + 1;
    for (; end < input.length; end++) {
      const marker = blockMarker(input[end]);
      if (marker === "{{") depth++;
      else if (marker === "}}" && --depth === 0) break;
    }
    if (depth !== 0) { result.push(...input.slice(i)); break; }
    if (end === i + 2 && isFormulaBlock(input[i + 1])) {
      result.push({ type: "recallBlock", children: [input[i + 1]],
        data: { hName: "div", hProperties: { className: "recall-block" } } });
    } else result.push(...input.slice(i, end + 1));
    i = end + 1;
  }
  tree.children = result;
}
/** Opt-in inline and explicit formula groups. Never parse code, URLs, raw HTML or math source. */
export function remarkRecall() {
  return (tree: Node) => {
    const visit = (node: Node) => {
      if (!node.children || ["code", "inlineCode", "math", "inlineMath", "html", "link", "linkReference"].includes(node.type)) return;
      node.children.forEach(visit);
      if (!["paragraph", "heading", "tableCell"].includes(node.type)) return;
      const result: Node[] = [];
      let group: Node[] | undefined;
      let invalid = false;
      const append = (child: Node) => (group || result).push(child);
      for (const child of node.children) {
        if (child.type !== "text") { append(child); continue; }
        for (const part of (child.value || "").split(/(\{\{|\}\})/)) {
          if (part === "{{") {
            if (group) { invalid = true; break; }
            group = [];
          } else if (part === "}}") {
            if (!group) { invalid = true; break; }
            result.push({ type: "recall", children: group, data: { hName: "span", hProperties: { className: "recall-mask" } } });
            group = undefined;
          } else if (part) append({ type: "text", value: part });
        }
        if (invalid) break;
      }
      // Malformed annotations stay visible; never accidentally hide the rest of a card.
      if (!invalid && !group) node.children = result;
    };
    visit(tree);
    maskFormulaBlocks(tree);
  };
}
function CachedFigure({ namespace, image, alt }: {
  namespace: string;
  image: CardImage;
  alt: string;
}) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let disposed = false;
    let objectUrl = "";
    setSrc("");
    void cachedImage(namespace, image).then((blob) => {
      if (!disposed && blob) {
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      }
    }).catch(() => {});
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [namespace, image]);
  return src
    ? <img className="card-figure" src={src} alt={alt} decoding="async" onError={() => setSrc("")} />
    : <span className="card-figure-placeholder">{alt}（图片未就绪，可同步资料）</span>;
}

export const MaskedMarkdown = memo(function MaskedMarkdown({
  content, revealed, namespace, images,
}: { content: string; revealed: boolean; namespace?: string; images?: CardImage[] }) {
  return <article className="markdown panel">
    <Markdown remarkPlugins={[remarkGfm, remarkMath, remarkRecall]}
      rehypePlugins={[[rehypeKatex, { strict: false, trust: false }]]}
      components={{
        img: ({ src, alt }) => {
          const id = typeof src === "string" && /^card-image\/([a-z0-9_-]+)$/.exec(src)?.[1];
          const image = id && images?.find((item) => item.id === id);
          return image && namespace
            ? <CachedFigure key={`${namespace}:${image.hash}`} namespace={namespace} image={image} alt={alt || "卡片图片"} />
            : alt ? <span className="card-figure-placeholder">{alt}</span> : null;
        },
        span: ({ node: _node, children, className, ...props }) => className === "recall-mask" && !revealed
          ? <span className="recall-mask concealed" aria-label="背诵内容已遮住"><span aria-hidden="true">{children}</span></span>
          : <span {...props} className={className}>{children}</span>,
        div: ({ node: _node, children, className, ...props }) => className === "recall-block" && !revealed
          ? <div className="recall-block concealed" role="group" aria-label="公式已遮住"><div aria-hidden="true">{children}</div></div>
          : <div {...props} className={className}>{children}</div>,
        a: ({ children, href }) => /^https?:\/\//.test(href || "")
          ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
      }}>{content}</Markdown>
  </article>;
});
