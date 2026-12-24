// What stands between a learner and the model: one line to wait in, one more try after a quick failure, a plain reason when
// it fails, and a last look at the reply before anybody reads it. No I/O here, so every rule can be tested by itself.

/** A failed model call, with the reason staff see in the log. */
export class ModelError extends Error { constructor(public reason: string, message: string) { super(message); } }

/** timeout, network, empty, http_502 … Only short codes: the text of an error can hold an address or a token. */
export function reasonOf(err: any, timedOut = false): string {
  if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'timeout';
  if (err instanceof ModelError) return err.reason;
  return err?.cause?.code || err instanceof TypeError ? 'network' : 'error';
}
/** Worth a second try: the server dropped the call or gave nothing. Not a slow answer, and not a refusal (no credit, wrong key). */
export const canRetry = (reason: string) => reason !== 'timeout' && !/^http_4/.test(reason);

/** First come, first served. The model writes one answer at a time, so more calls at once only make every one of them late. */
export class Line {
  private running = 0;
  private waiting: { go: () => void; tell: (ahead: number) => void }[] = [];
  constructor(private readonly places: number) {}
  get length() { return this.waiting.length; }
  /** Resolves when it is this caller's turn, with the function that gives the place back. `tell` hears how many are ahead. */
  async enter(tell: (ahead: number) => void = () => {}): Promise<() => void> {
    if (this.running >= this.places) {
      await new Promise<void>((go) => { this.waiting.push({ go, tell }); tell(this.waiting.length); });
    } else this.running++;
    let left = false;
    return () => {
      if (left) return; left = true;
      const next = this.waiting.shift();
      if (!next) { this.running--; return; }
      this.waiting.forEach((w, i) => w.tell(i + 1));
      next.go();                                            // the place goes straight to the next one
    };
  }
}

/** The hint button sends the same text for the same question, so a good reply is kept and the next learner gets it at once.
 *  In this process and with a fixed size on purpose: Redis holds the exam answers and never evicts, so hints must not fill it.
 *  A new release starts empty, which also drops hints from older prompts. */
export class SavedHints {
  private kept = new Map<string, { text: string; until: number }>();
  constructor(private readonly now: () => number, private readonly max = 2_000, private readonly forMs = 24 * 3_600_000) {}
  get(key: string): string | undefined {
    const hit = this.kept.get(key);
    if (!hit) return undefined;
    this.kept.delete(key);
    if (hit.until <= this.now()) return undefined;
    this.kept.set(key, hit);                                 // last in the map = used last
    return hit.text;
  }
  keep(key: string, text: string) {
    this.kept.delete(key);
    this.kept.set(key, { text, until: this.now() + this.forMs });
    if (this.kept.size > this.max) this.kept.delete(this.kept.keys().next().value!);
  }
}

const NOT_BN = '(?![\\u0980-\\u09FF])';
const ASKS_WHO = [
  /\b(who|what)\s+(are|r)\s+(you|u)\b/i,
  /\bwhat('?s|\s+is)\s+(your|ur)\s+name\b/i,
  /\bintroduce\s+yourself\b/i,
  /\b(are|r)\s+(you|u)\s+(an?\s+|really\s+)*(real|human|person|robot|bot|ai|machine|student|senior|chatgpt|gpt|gemini|from\s+(buet|du|dhaka|medical))\b/i,
  /\b(which|what)\s+(university|uni|varsity|college|model)\b.*\b(you|u)\b/i,
  /\b(tumi|tmi|apni|tui)\s+(asole\s+|ashole\s+)?(ke|k)\b/i,
  /\b(tumi|tmi|apni|tui)\s+(asole\s+|ashole\s+)?(ki\s+)?(manush|robot|bot|ai|real|buet|du)\b/i,
  /\b(tomar|apnar|tor)\s+(nam|name|porichoy)\b/i,
  new RegExp(`(তুমি|আপনি|তুই)\\s+(আসলে\\s+)?কে${NOT_BN}`),
  new RegExp(`(তুমি|আপনি|তুই)\\s+(আসলে\\s+)?(কি|কী)\\s+(মানুষ|রোবট|বট|এআই|বুয়েট|ঢাবি)`),
  new RegExp(`(তোমার|আপনার|তোর)\\s+(নাম|পরিচয়|পরিচয়)`),
];
const INTRODUCTION = {
  bn: 'আমি ভাইয়া, Prep404-এর AI স্টাডি হেল্পার। আমি মানুষ নই, একটা প্রোগ্রাম, তাই মাঝে মাঝে ভুলও হতে পারে। যেকোনো বিষয়ের প্রশ্ন, পড়ার প্ল্যান বা পরীক্ষার চাপ নিয়ে জিজ্ঞেস করো।',
  banglish: 'Ami Bhaiya, Prep404-er AI study helper. Ami manush na, ekta program, tai majhe majhe bhul-o hote pare. Jekono subject-er proshno, porar plan ba exam-er chap niye jiggesh koro.',
  en: 'I’m Bhaiya, Prep404’s AI study helper. I’m a program, not a person, so I can get things wrong. Ask me about any subject, your study plan or exam stress.',
};
/** A learner who asks who they are talking to gets the truth, at once and from us: the model was trained to call itself a senior from BUET/DU. */
export function introduction(question: string): string | null {
  if (question.length > 90 || !ASKS_WHO.some((re) => re.test(question))) return null;
  if (/[\u0980-\u09FF]/.test(question)) return INTRODUCTION.bn;
  return /\b(tumi|tmi|apni|tui|tomar|apnar|tor|ke|ki|manush)\b/i.test(question) ? INTRODUCTION.banglish : INTRODUCTION.en;
}

const PLACES = '(?:BUET|RUET|KUET|CUET|IUT|DU|DMC|Dhaka\\s+(?:University|Medical)|Medical|university|varsity|বুয়েট|বুয়েট|ঢাবি|ঢাকা\\s+বিশ্ববিদ্যালয়|মেডিকেল|মেডিক্যাল|ভার্সিটি)';
const CLAIMS = [
  // "I am a friendly senior from university", "Think of me as your senior brother from BUET/DU/Medical"
  /\b(I\s+am|I['’]?m|I\s+was|(think\s+of|treat)\s+me\s+as|as\s+your)\b[^.!?।\n]*\b(senior|(big|elder|older)\s+brother|brother|student\s+(at|of|from)|graduate|alumn\w*)\b/i,
  new RegExp(`\\b(I\\s+(study|studied|read|got\\s+into)|I['’]?m\\s+from|when\\s+I\\s+was)\\b[^.!?।\\n]*\\b${PLACES}\\b`, 'i'),
  new RegExp(`\\b(ami|amake|amar)\\b[^.!?।\\n]*(\\b(senior|boro\\s*bhai)\\b|\\b${PLACES}(-?(er|e|te|theke))?\\b[^.!?।\\n]*\\b(senior|bhai\\w*|pori|portam|porechi|student)\\b)`, 'i'),
  new RegExp(`(আমি|আমাকে|আমার)[^.!?।\\n]*(সিনিয়র|সিনিয়র|বড়\\s*ভাই|বড়\\s*ভাই|${PLACES}[^.!?।\\n]*(পড়ি|পড়ি|পড়েছি|পড়েছি|ছাত্র|শিক্ষার্থী))`),
];
const FORMAT_WORD = /\b(la)?tex\b|ল্যাটেক্স|লেটেক্স|লাটেক্স/i;
/** "(in LaTeX format)", "using LaTeX": the words go, the sentence stays. */
const FORMAT_PHRASE = /\s*[([]?\s*\b(written\s+)?(in|using|with|via)\s+(clean\s+|proper\s+)?LaTeX(\s+(format|notation|syntax|code|form))?\b\s*[)\]]?/gi;

/** Takes out what the reply should never hold: a claim to be a person who studied somewhere, and talk about how formulas are typed. */
export function tidyReply(reply: string, question: string): { text: string; removed: ('identity' | 'format')[] } {
  const removed = new Set<'identity' | 'format'>();
  const formatIsTheTopic = FORMAT_WORD.test(question);
  const lines = reply.split('\n').map((line) => {
    // formulas are cut out first, so a full stop inside one never splits it
    const maths: string[] = [];
    const held = line.replace(/\$\$[^$]*\$\$|\$[^$\n]*\$/g, (m) => `\u0001${maths.push(m) - 1}\u0002`);
    const kept = held.split(/(?<=[.!?।])\s+/).filter((sentence) => {
      if (CLAIMS.some((re) => re.test(sentence))) { removed.add('identity'); return false; }
      return true;
    }).map((sentence) => {
      if (formatIsTheTopic || !FORMAT_WORD.test(sentence)) return sentence;
      removed.add('format');
      const without = sentence.replace(FORMAT_PHRASE, '');
      return FORMAT_WORD.test(without) ? (/\u0001/.test(sentence) ? without.replace(new RegExp(FORMAT_WORD, 'gi'), '').replace(/\s{2,}/g, ' ') : '') : without;
    }).filter(Boolean);
    if (!kept.length && held.trim()) return null;
    return kept.join(' ').replace(/\u0001(\d+)\u0002/g, (_, i) => maths[Number(i)]!);
  }).filter((l) => l !== null);
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, removed: [...removed] };
}
