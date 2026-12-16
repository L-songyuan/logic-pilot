import { randomUUID } from "node:crypto";
import type { Args } from "./catalog.ts";
import { native, problem, type Outcome } from "./bridge.ts";
import { insist, sha, stable } from "./local.ts";

type Card = {
  ticket: string;
  skill: string;
  difficulty: string;
  answer: string;
  nonce: string;
  hashes: string[];
  commitment: string;
  until: number;
};
type Score = Omit<Card, "until"> & {
  listener: string;
  model: string;
  choice: string;
  confidence: number;
  comment: string;
  correct: boolean;
};
export function scoreSummary(items: Score[]) {
  const total = items.length,
    correct = items.filter((x) => x.correct).length;
  const equal = items.filter((x) => x.answer === "same");
  const judged = items.filter((x) => x.choice !== "unsure");
  const uncertain = total - judged.length;
  // Approximate score interval for this sample only. No model certification.
  const z = 1.96,
    p = total ? correct / total : 0,
    a = total ? (z * z) / total : 0;
  const mid = (p + a / 2) / (1 + a),
    d = total ? (z * Math.sqrt((p * (1 - p) + a / 4) / total)) / (1 + a) : 0;
  return {
    total,
    correct,
    uncertain,
    accuracy: total ? +p.toFixed(4) : null,
    interval95: total ? [+Math.max(0, mid - d).toFixed(3), +Math.min(1, mid + d).toFixed(3)] : null,
    identicalTrials: equal.length,
    falseDifferences: equal.filter((x) => x.choice === "A" || x.choice === "B").length,
    differentTrials: total - equal.length,
    missedDifferences: items.filter((x) => x.answer !== "same" && x.choice === "same").length,
    confidentErrors: items.filter((x) => !x.correct && x.confidence >= 0.8).length,
    confidenceError: judged.length
      ? +(judged.reduce((s, x) => s + (x.confidence - Number(x.correct)) ** 2, 0) / judged.length).toFixed(5)
      : null,
  };
}

export class EarRoom {
  private pending = new Map<string, Card>();
  private scores: Score[] = [];
  private expired = 0;
  private readonly reader: typeof native;
  constructor(reader: typeof native = native) {
    this.reader = reader;
  }
  async call(a: Args, signal?: AbortSignal): Promise<Outcome> {
    try {
      for (const [k, c] of this.pending)
        if (c.until <= Date.now()) {
          this.pending.delete(k);
          this.expired++;
        }
      if (a.action === "summary") {
        const filtered = this.scores.filter(
          (s) =>
            (!a.listener || a.listener === s.listener) &&
            (!a.model || s.model === a.model) &&
            (!a.difficulty || s.difficulty === a.difficulty) &&
            (!a.skill || s.skill === a.skill),
        );
        const by = (key: "skill" | "difficulty") =>
          Object.fromEntries(
            [...new Set(filtered.map((x) => x[key]))]
              .sort()
              .map((k) => [k, scoreSummary(filtered.filter((x) => x[key] === k))]),
          );
        return {
          status: "observed",
          ...scoreSummary(filtered),
          bySkill: by("skill"),
          byDifficulty: by("difficulty"),
          listeners: [...new Set(filtered.map((s) => s.listener + "/" + s.model))],
          pending: this.pending.size,
          expired: this.expired,
          scope:
            "Answered synthetic trials in this connection. Listener identity is declared by the caller. No claims about general musical taste. The interval is the approximate Wilson interval.",
        };
      }
      if (a.action === "answer") {
        const c = this.pending.get(String(a.ticket));
        insist(c, "Expired, already scored or unknown trial on this connection.");
        const choice = String(a.choice),
          listener = String(a.listener),
          model = String(a.model ?? "").trim();
        insist(
          ["A", "B", "same", "unsure"].includes(choice) &&
            ["human", "audioModel"].includes(listener) &&
            (listener !== "audioModel" || model) &&
            typeof a.comment === "string" &&
            a.comment.trim() &&
            typeof a.confidence === "number" &&
            a.confidence >= 0 &&
            a.confidence <= 1,
          "Report the actual judgment, listener, confidence and one concrete observation.",
        );
        this.pending.delete(c.ticket);
        const { until, ...evidence } = c;
        const entry = {
          ...evidence,
          listener,
          model,
          choice,
          confidence: a.confidence,
          comment: a.comment,
          correct: choice === c.answer,
        };
        this.scores.push(entry);
        return {
          status: "observed",
          ...entry,
          scored: this.scores.length,
          scope: "Score of this procedural trial only. PCM hashes follow A then B.",
        };
      }
      insist(
        a.action === "challenge" && a.includeAudio === true && typeof a.skill === "string",
        "Choose a skill and explicitly request the synthetic pair.",
      );
      insist(
        this.pending.size < 16 && this.pending.size + this.scores.length + this.expired < 256,
        "Finish pending trials or use a fresh session.",
      );
      const skill = a.skill,
        difficulty = String(a.difficulty ?? "standard");
      const r = await this.reader(
        "ear",
        { action: "challenge", skill, difficulty, includeAudio: true },
        signal,
      );
      if (r.status !== "observed") return problem("ear_fixture", "The blind signals could not be verified.");
      const answer = String(r._answer);
      insist(
        Array.isArray(r._clips) && r._clips.length === 2 && ["A", "B", "same"].includes(answer),
        "Incomplete ear trial.",
      );
      const hashes = r._clips.map((w) => sha(Buffer.from(w, "base64")));
      insist((hashes[0] === hashes[1]) === (answer === "same"), "Control signal mismatch.");
      const ticket = randomUUID(),
        nonce = randomUUID();
      const commitment = sha(stable([ticket, skill, difficulty, answer, hashes, nonce]));
      this.pending.set(ticket, {
        ticket,
        skill,
        difficulty,
        answer,
        hashes,
        nonce,
        commitment,
        until: Date.now() + 900000,
      });
      return {
        status: "observed",
        ticket,
        skill,
        difficulty,
        question: r.question,
        seconds: r.seconds,
        commitment,
        order: ["A", "B"],
        choices: ["A", "B", "same", "unsure"],
        matched: true,
        audioCount: 2,
        expiresInSeconds: 900,
        _clips: r._clips,
        scope:
          "Two synthetic loudness-matched test signals. Answer by listening only. They can be identical. No playback or project access.",
      };
    } catch (e) {
      return problem("ear_trial", String(e).slice(0, 380));
    }
  }
}
