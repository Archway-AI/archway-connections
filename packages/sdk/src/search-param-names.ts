/** The parameter names of a URL's query. */
export function* searchParamNames(url: URL): Generator<string> {
  for (const part of new Set(url.search.slice(1).split("&"))) yield* new URLSearchParams(part).keys();
}
