import { ArrowLeft, ChartNoAxesCombined, ChevronRight } from "lucide-react";

const distributionIndex = "option-distribution";
const distributionSubjects = [
  {
    id: "politics",
    name: "政治",
    title: "政治真题多选",
    coverage: "2016–2026 · 176 题",
    charts: [
      {
        file: "chart1_year_size.png",
        title: "每年 2、3、4 项答案的题数",
        width: 1639, height: 840,
        takeaway: "176 题中，两项 33 题（19%），三项 99 题（56%），全选 44 题（25%）。比较 2016–2020 和 2022–2026 两段各 80 题，两项从 9 题增至 21 题，全选从 25 题降至 14 题，三项分别是 46、45 题。",
      },
      {
        file: "chart2_position.png",
        title: "按题号的字母出现率与平均选项数",
        width: 1639, height: 1200,
        takeaway: "第 18–20、27–28 题的平均选项数相对较少，每个题号只统计了 11 题。A、B、C、D 的总体出现率约 74%–79%，复查时不用凑字母。",
      },
      {
        file: "chart3_combos.png",
        title: "答案组合频数",
        width: 1594, height: 817,
        takeaway: "四种三项组合各出现 24–25 次。红框标记六种两项组合，AC 出现 11 次，BC 和 AD 各 3 次，并列最少。",
      },
      {
        file: "chart4_shizheng.png",
        title: "时政题（32、33）与前面题目的对照",
        width: 1520, height: 800,
        takeaway: "时政题全选 9/22（41%），第 18–31 题全选 35/154（23%）。时政组只有 22 题，比例供复查时参考。",
      },
    ],
    notesTitle: "考场复查速记",
    notesIntro: "先按题干和选项内容判断。下列数字来自历年答案键，多选错一项整题不得分。",
    notes: [
      {
        title: "时政题只选了两项",
        detail: "第 32、33 题共 22 题，样本里都是三项或全选。只选两项时，重点复查剩下两项。",
      },
      {
        title: "三项有把握，第四项犹豫",
        detail: "在包含同一组三项的历史答案中，全选占约 64%–65%（44/68 或 44/69）。用这个比例提醒自己复查第四项的条件和用词。",
      },
      {
        title: "两项有把握，其余待定",
        detail: "在包含同一对选项的历史答案中，恰好只选这两项的比例约 3%–11%，随组合而变。回到题干，把剩下两项逐个判断。",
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
          <p className="distribution-hint">{subject.coverage}</p>
          <article className="panel markdown distribution-notes">
            <h2>{subject.notesTitle}</h2>
            <p>{subject.notesIntro}</p>
            <ul>
              {subject.notes.map(({ title, detail }) => (
                <li key={title}><strong>{title}。</strong>{detail}</li>
              ))}
            </ul>
          </article>
          <p className="distribution-hint distribution-chart-hint">点击图片查看大图</p>
          <div className="distribution-charts">
            {subject.charts.map(({ file, title, width, height, takeaway }) => {
              const src = `${import.meta.env.BASE_URL}option-distribution/${subject.id}/${file}`;
              return (
                <figure className="panel distribution-chart" key={file}>
                  <a href={src} target="_blank" rel="noopener" aria-label={`查看大图：${title}`}>
                    <img src={src} alt={title} width={width} height={height} />
                  </a>
                  <figcaption>{takeaway}</figcaption>
                </figure>
              );
            })}
          </div>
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
