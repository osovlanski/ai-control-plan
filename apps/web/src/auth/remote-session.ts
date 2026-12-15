import { createContext, useContext } from "react";

/**
 * What the remote (private Web link) session offers the frame. Null in local mode and on the
 * public read-only app, so those frames render no Sign out at all.
 */
export type RemoteSession = { signOut: () => void };

export const RemoteSessionContext = createContext<RemoteSession | null>(null);

export function useRemoteSession(): RemoteSession | null {
  return useContext(RemoteSessionContext);
}
