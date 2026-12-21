import { Prism } from "prism-react-renderer";
import SyntaxWorker from "./codeWorker?worker";
import { highlighted, tokenize, type Fence, type Highlighted, type Reply, type Tokens } from "./codeTokens";
import type { AgentConversation } from "./agentTypes";

type Job = Fence & { snapshot: AgentConversation };

// This is only a prediction. ReactMarkdown decides what is actually code.
// The view checks both the exact text and language before using a result.
function openFence(snapshot: AgentConversation): Job | undefined {
  const last = snapshot.messages[snapshot.messages.length - 1];
  if (last?.role !== "assistant" || last.content.length < 32768) return;
  const text = last.content;
  const offset = Math.max(text.lastIndexOf("\n~~~"), text.lastIndexOf("\n```")) + 1;
  if (text.length - offset < 32768) return;
  const header = /^(?:~~~|```)(\w+)\n/.exec(text.slice(offset, offset + 64));
  if (!header) return;
  const language = header[1].toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(Prism.languages, language) || typeof Prism.languages[language] !== "object") return;
  return { snapshot, language, code: text.slice(offset + header[0].length) };
}

// Each snapshot includes all previous deltas. Only one parse and the latest
// waiting snapshot are needed. ChatRun keeps the authoritative conversation
// and publishes its final state directly on completion or cancellation.
export class StreamSyntax {
  private worker?: Worker;
  private active?: Job;
  private queued?: Job;
  private tokens: Tokens = [];
  private id = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private disabled = false;

  constructor(private commit: (snapshot: AgentConversation, hint?: Highlighted) => void) {}

  publish = (snapshot: AgentConversation) => {
    const job = !this.disabled && openFence(snapshot);
    if (!job) {
      if (this.worker) this.close();
      this.commit(snapshot);
      return;
    }
    const last = this.queued ?? this.active;
    if (last && (last.language !== job.language || !job.code.startsWith(last.code))) this.close();
    if (this.active) {
      // The first snapshot is already on screen. Start its watchdog only
      // once there is a second snapshot waiting for the worker. Mounting a
      // large block can itself delay delivery of the initial reply.
      if (this.id === 1 && !this.queued) this.watch(this.active);
      this.queued = job;
    } else this.submit(job);
  };

  private watch(job: Job) {
    this.timer = setTimeout(() => {
      if (job === this.active) this.fallback();
    }, 150);
  }

  private submit(job: Job) {
    this.active = job;
    try {
      if (!this.worker) {
        const worker = this.worker = new SyntaxWorker();
        worker.onmessage = ({ data }: MessageEvent<Reply>) => {
          if (worker === this.worker) this.receive(data);
        };
        worker.onerror = worker.onmessageerror = (event: Event) => {
          event.preventDefault();
          if (worker === this.worker) this.fallback();
        };
      }
      const { code, language } = job;
      const id = ++this.id;
      this.worker.postMessage({ id, code, language });
      if (id === 1) {
        // Paint the initial block at the usual time, even during cold worker
        // startup. This avoids copying thousands of initial objects over IPC.
        this.tokens = tokenize(job);
        this.commit(job.snapshot, highlighted(job, this.tokens));
      } else this.watch(job);
    } catch { this.fallback(); }
  }

  private receive(data: Reply) {
    if (!data) return this.fallback();
    const { id, keep, tail } = data;
    const job = this.active;
    if (!job || id !== this.id || !Number.isInteger(keep) || keep < 0 ||
        keep > this.tokens.length || (id === 1 && keep !== this.tokens.length)) return this.fallback();
    clearTimeout(this.timer);
    if (id !== 1) {
      try {
        const next = JSON.parse(tail);
        if (!Array.isArray(next)) return this.fallback();
        this.tokens = this.tokens.slice(0, keep).concat(next);
        this.commit(job.snapshot, highlighted(job, this.tokens));
      } catch { return this.fallback(); }
    }
    this.active = undefined;
    if (this.queued) {
      const queued = this.queued;
      this.queued = undefined;
      this.submit(queued);
    }
  }

  private fallback() {
    this.disabled = true;
    const job = this.queued ?? this.active;
    this.close();
    if (job) this.commit(job.snapshot);
  }

  close() {
    clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = undefined;
    this.tokens = [];
    this.active = this.queued = undefined;
    this.id = 0;
  }
}
