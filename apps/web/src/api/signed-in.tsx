import { createContext, useContext } from "react";
import type { Session } from "./types";

/**
 * Who is signed in, for the pages: the signed-in app gives it to everything under its frame.
 * Null outside it, as for a page shown on its own.
 */
const SignedInContext = createContext<Session | null>(null);

export const SignedInProvider = SignedInContext.Provider;

/** Who is signed in. Null outside the signed-in app. */
export function useSignedIn(): Session | null {
  return useContext(SignedInContext);
}
