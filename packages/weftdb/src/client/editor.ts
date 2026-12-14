export class TextFieldBuffer {
  #focused = false;
  #held: string | undefined;

  focus(): void {
    this.#focused = true;
  }

  receive(value: string): string | undefined {
    if (!this.#focused) return value;
    this.#held = value;
    return undefined;
  }

  blur(): string | undefined {
    this.#focused = false;
    const held = this.#held;
    this.#held = undefined;
    return held;
  }
}
