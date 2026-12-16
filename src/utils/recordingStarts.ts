// Native recording can receive input as soon as the writer is installed,
// before the renderer receives the start reply.
export class RecordingStarts {
  private readonly pending = new Map<string, { id: string; error?: string }>();

  async start(sessionId: string, id: string, open: () => Promise<string>): Promise<string> {
    if (this.pending.has(sessionId)) throw new Error("Recording is already starting.");
    const request: { id: string; error?: string } = { id };
    this.pending.set(sessionId, request);
    try {
      const result = await open();
      if (request.error) throw new Error(request.error);
      return result;
    } finally {
      this.pending.delete(sessionId);
    }
  }

  interrupt(sessionId: string, id: string, message: string): void {
    const request = this.pending.get(sessionId);
    if (request?.id === id) request.error = message || "Recording stopped.";
  }
}
