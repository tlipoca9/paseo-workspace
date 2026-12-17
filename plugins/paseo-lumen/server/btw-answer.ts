export interface BtwAnswerSegment {
  messageId?: string;
  text: string;
}

/**
 * Accumulates streamed assistant text across a single `/btw` turn and reconciles
 * it against `waitForFinish().lastMessage`.
 *
 * Paseo's `waitForFinish().lastMessage` only returns the *last* contiguous
 * `assistant_message` in the timeline. Overwriting `turn.answer` directly with
 * `lastMessage` discards earlier assistant messages whenever a turn emits more
 * than one message block (e.g. text -> tool call -> text, or hook continuations).
 */
export class BtwAnswerAccumulator {
  private readonly segments: BtwAnswerSegment[] = [];
  private forceBreakAfterTool = false;
  private softBreakAfterReasoning = false;

  /** Records an intervening tool call; even same-messageId text after a tool starts a new block. */
  markToolCall(): void {
    if (this.segments.length > 0) {
      this.forceBreakAfterTool = true;
    }
  }

  /** Records an intervening reasoning block; separates subsequent text unless tied to the same messageId. */
  markReasoning(): void {
    if (this.segments.length > 0) {
      this.softBreakAfterReasoning = true;
    }
  }

  appendAssistantText(text: string, messageId?: string): boolean {
    if (!text) return false;
    const last = this.segments[this.segments.length - 1];
    let sameSegment = false;
    if (last !== undefined && !this.forceBreakAfterTool) {
      if (messageId !== undefined && last.messageId !== undefined) {
        sameSegment = last.messageId === messageId;
      } else {
        sameSegment = !this.softBreakAfterReasoning;
      }
    }

    if (sameSegment && last) {
      last.text += text;
      if (messageId !== undefined && last.messageId === undefined) {
        last.messageId = messageId;
      }
    } else {
      this.segments.push({ ...(messageId !== undefined ? { messageId } : {}), text });
    }
    this.forceBreakAfterTool = false;
    this.softBreakAfterReasoning = false;
    return true;
  }

  getText(): string {
    return this.segments
      .map((seg) => seg.text)
      .filter((t) => t.trim().length > 0)
      .join("\n\n");
  }

  /**
   * Reconciles live-streamed segments with `waitForFinish().lastMessage`:
   * - If nothing streamed, uses `lastMessage`.
   * - If `lastMessage` extends the last streamed segment (trailing delta raced with `waitForFinish`),
   *   updates only that final segment while keeping all earlier segments intact.
   * - If `lastMessage` matches the last streamed segment, keeps all segments intact.
   * - If `lastMessage` is a distinct final message missed by the live stream, appends it.
   */
  finalize(lastMessage?: string | null): string {
    const final = typeof lastMessage === "string" ? lastMessage : "";
    if (!final.trim()) {
      return this.getText();
    }

    let lastIdx = this.segments.length - 1;
    while (lastIdx >= 0 && this.segments[lastIdx]!.text.trim().length === 0) {
      lastIdx -= 1;
    }

    if (lastIdx < 0) {
      this.segments.push({ text: final });
      return this.getText();
    }

    const last = this.segments[lastIdx]!;
    if (final === last.text || last.text.trim() === final.trim()) {
      return this.getText();
    }
    if (final.startsWith(last.text)) {
      last.text = final;
      return this.getText();
    }
    if (last.text.startsWith(final) || last.text.endsWith(final)) {
      return this.getText();
    }
    this.segments.push({ text: final });
    return this.getText();
  }
}
