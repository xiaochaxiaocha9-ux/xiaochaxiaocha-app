import { ArrowLeft, ChartNoAxesCombined, ChevronRight } from "lucide-react";

const distributionIndex = "option-distribution";
const distributionSubjects = [
  {
    id: "politics",
    name: "政治",
    title: "政治真题多选",
    coverage: "2016–2026 · 176 题",
    charts: [
      { file: "chart1_year_size.png", title: "每年 2、3、4 项答案的题数", width: 1639, height: 840 },
      { file: "chart2_position.png", title: "按题号的字母出现率与平均选项数", width: 1639, height: 1200 },
      { file: "chart3_combos.png", title: "答案组合频数", width: 1639, height: 840 },
      { file: "chart4_shizheng.png", title: "时政题（32、33）与前面题目的对照", width: 1520, height: 800 },
    ],
    notesTitle: "政治多选答案分布速记（真题 2016–2026，n=176）",
    notes: [
      {
        title: "硬规律",
        lines: [
          "时政题（第 32、33 题）：11 年从未出现 2 项答案（n=22，全是 3–4 项）。只勾两项时默认自己漏选，回头再审剩下两项。",
          "选项个数基准：3 项 56%、全选 25%、2 项 19%，无 1 项答案。",
        ],
      },
      {
        title: "可用的先验",
        lines: [
          "三项已定、第四项纯赌：历史上变全选 65% vs 恰好三项 35%（分母 68–69）→ 偏勾。前提：三项可靠、第四项内容不明显错。",
          "只定下两项时：答案恰好就是这两项的只有 3%–11% → 默认还要再添，重点复查剩下两项。",
          "时政全选率 41%（9/22），高于前面题目的 23%——次级提示，样本小。",
        ],
      },
      {
        title: "不要用的",
        lines: [
          '字母配额：A/B/C/D 出现率 74%–79%，基本均匀，"选 C 多"不成立，复查不用数字母。',
          "老印象：全选在逐年减少（2025 年 2 题、2026 年 1 题），2 项在增多；别拿早年分布套新卷。",
        ],
      },
    ],
  },
] as const;

type DistributionSubject = (typeof distributionSubjects)[number]["id"];
export type OptionDistributionRoute =
  | typeof distributionIndex
  | `${typeof distributionIndex}/${DistributionSubject}`;

export function isOptionDistributionPage(route: string): route is OptionDistributionRoute {
  return route === distributionIndex || distributionSubjects.some(({ id }) => route === `${distributionIndex}/${id}`);
}

export function OptionDistributionEntry({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="panel distribution-entry">
      <button className="knowledge-row" onClick={onOpen}>
        <span className="row-icon"><ChartNoAxesCombined size={18} /></span>
        <span className="row-copy"><strong>选项分布</strong></span>
        <ChevronRight size={17} />
      </button>
    </div>
  );
}

export function OptionDistributionPage({ route, onNavigate }: {
  route: OptionDistributionRoute;
  onNavigate: (route: OptionDistributionRoute | "home") => void;
}) {
  const subject = distributionSubjects.find(({ id }) => route === `${distributionIndex}/${id}`);
  return (
    <div className="distribution-page">
      <button className="back" onClick={() => onNavigate(subject ? distributionIndex : "home")}>
        <ArrowLeft size={17} /> {subject ? "选项分布" : "首页"}
      </button>
      <h1>{subject?.title ?? "选项分布"}</h1>
      {subject ? (
        <>
          <p className="distribution-hint">点击图片查看原图</p>
          <div className="distribution-charts">
            {subject.charts.map(({ file, title, width, height }) => {
              const src = `${import.meta.env.BASE_URL}option-distribution/${subject.id}/${file}`;
              return (
                <a className="panel distribution-chart" key={file} href={src} target="_blank" rel="noopener" aria-label={`查看原图：${title}`}>
                  <img src={src} alt={title} width={width} height={height} />
                </a>
              );
            })}
          </div>
          <article className="panel markdown distribution-notes">
            <h2>{subject.notesTitle}</h2>
            {subject.notes.map(({ title, lines }) => (
              <section key={title}>
                <h3>{title}</h3>
                <ul>{lines.map((line) => <li key={line}>{line}</li>)}</ul>
              </section>
            ))}
          </article>
        </>
      ) : (
        <div className="panel distribution-subjects">
          {distributionSubjects.map(({ id, name, coverage }) => (
            <button className="knowledge-row" key={id} onClick={() => onNavigate(`${distributionIndex}/${id}`)}>
              <span className="row-copy"><strong>{name}</strong><small>{coverage}</small></span>
              <ChevronRight size={17} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
