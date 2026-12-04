// Minimal ambient declaration for the tiny slice of jsdom the Setup Engine uses.
//
// jsdom ships no bundled type declarations and `@types/jsdom` is not a
// dependency of this package, so this file declares just the surface that
// `validate.ts` (headless dashboard render) and `test/smoke.test.ts` touch:
// the `JSDOM` document wrapper, its `window`, and the `VirtualConsole` used to
// capture page-thrown JS errors. Keep it narrow — extend only when a new call
// site needs more.

declare module "jsdom" {
  export interface DOMWindow {
    /** Indirect eval in the page realm — reads global lexical `const`/`let`. */
    eval(code: string): unknown;
    /** Release the window's resources / timers. */
    close(): void;
    document: Document;
    [key: string]: unknown;
  }

  export interface ConstructorOptions {
    runScripts?: "dangerously" | "outside-only";
    virtualConsole?: VirtualConsole;
    url?: string;
    referrer?: string;
    contentType?: string;
    pretendToBeVisual?: boolean;
    resources?: "usable" | undefined;
  }

  export class VirtualConsole {
    /** Errors thrown by page scripts surface here (not on the normal console). */
    on(event: "jsdomError", handler: (error: Error) => void): this;
    on(event: string, handler: (...args: unknown[]) => void): this;
    sendTo(console: Console): this;
  }

  export class JSDOM {
    constructor(html?: string, options?: ConstructorOptions);
    readonly window: DOMWindow;
    serialize(): string;
  }

  export function fromFile(path: string, options?: ConstructorOptions): Promise<JSDOM>;
}
