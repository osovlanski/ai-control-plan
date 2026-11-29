import "../styles/mission-ideas.css";

type MissionIdea = {
  title: string;
  goal: string;
  success: string;
  question?: string;
  reference?: { url: string; label: string };
};

const sampleGroups: { name: string; cards: MissionIdea[] }[] = [
  {
    name: "Ideas",
    cards: [
      {
        title: "Compare running now with running overnight",
        goal: "Before I start a long mission, show me whether running it tonight would fit my remaining model quota better.",
        success: "I can compare the estimated duration and usage for both windows before deciding.",
        question: "Should weekends follow the same rules as weeknights?",
      },
      {
        title: "See who is already working on an idea",
        goal: "Before I hand off an idea, show me whether Claude or Codex is already working on it.",
        success: "I can open the existing branch or pull request from the idea.",
        question: "Which signal should count as a match when there is no backlog ID?",
      },
    ],
  },
  {
    name: "Needs clarification",
    cards: [
      {
        title: "Resume a mission from my phone",
        goal: "When I reopen a mission on my phone, show me what changed and whether it needs my input.",
        success: "After reconnecting, I can see the latest state and any pending approval.",
        question: "Which approval details need to be visible before I make a decision on mobile?",
      },
    ],
  },
  {
    name: "Ready to plan",
    cards: [
      {
        title: "Show what verified a mission",
        goal: "When a mission finishes, let me see which checks support the result.",
        success: "I can trace the verdict to the checked revision and see any checks the operator ran by hand.",
        reference: { url: "https://github.com/osovlanski/ai-control-plan/pull/270", label: "Example verification in PR #270" },
      },
    ],
  },
];

export function MissionIdeas() {
  return (
    <div className="mission-ideas">
      <header className="application-heading">
        <h1>Mission ideas</h1>
        <p>Sample ideas for work before it becomes a mission.</p>
      </header>
      <div className="mission-ideas-board">
        {sampleGroups.map(group => (
          <section className="mission-ideas-column" key={group.name} aria-label={group.name}>
            <h2>{group.name}</h2>
            {group.cards.map(card => (
              <details className="mission-idea" key={card.title}>
                <summary>
                  <span className="mission-idea-title">{card.title}</span>
                  <span className="mission-idea-goal">{card.goal}</span>
                </summary>
                <dl>
                  <dt>What success looks like</dt>
                  <dd>{card.success}</dd>
                  {card.question && <>
                    <dt>Open question</dt>
                    <dd>{card.question}</dd>
                  </>}
                </dl>
                {card.reference && <a href={card.reference.url}>{card.reference.label}</a>}
              </details>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
