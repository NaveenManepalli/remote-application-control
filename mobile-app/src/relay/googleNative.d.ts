/**
 * Type surface for the platform-split `googleNative` module (`.native.ts` on
 * device, `.web.ts` on web). tsc resolves `./googleNative` to this declaration;
 * Metro resolves the concrete platform file at bundle time.
 */
export declare function signInWithGoogleNative(): Promise<string>;
