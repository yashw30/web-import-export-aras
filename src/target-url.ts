/**
 * The server address the engine library takes (`http://host/PROJECT`, no `/Server/...`), from whatever the person pasted: the client
 * address (`http://host/PROJECT/Client/`), the server page (`http://host/PROJECT/Server/InnovatorServer.aspx`) or the address itself.
 */
export function normalizeTargetUrl(text: string): string {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) throw new Error("The target address must start with http:// or https://.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("The target address is not a valid address.");
  }
  const path = url.pathname
    .replace(/\/Client(\/.*)?$/i, "")
    .replace(/\/Server\/InnovatorServer\.aspx.*$/i, "")
    .replace(/\/OAuthServer(\/.*)?$/i, "")
    .replace(/\/Server\/?$/i, "")
    .replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

/** Whether two environments are the same server and database, so that sending from one to the other would send to itself. */
export function sameEnvironment(a: { url: string; database: string }, b: { url: string; database: string }): boolean {
  const key = (url: string): string => url.replace(/\/+$/, "").toLowerCase();
  return key(a.url) === key(b.url) && a.database.trim().toLowerCase() === b.database.trim().toLowerCase();
}

/** A failed call that never got an answer is, from a page, most often the target refusing this page's origin (CORS). */
export function explainNetworkFailure(text: string, targetUrl: string): string {
  if (!/failed to fetch|networkerror|load failed|network request failed|HttpRequestException|error occurred while sending the request/i.test(text)) return text;
  return (
    `Could not reach the target at ${targetUrl} from this page. Check the address and that the server is running; ` +
    "if it is on another host, its sign-in service (OAuthServer) must allow this page's origin (a server on the same host needs nothing).\n\n" +
    text
  );
}
