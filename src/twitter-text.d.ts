/** The slice of twitter-text this server uses. The package ships no types. */
declare module "twitter-text" {
  const twitter: {
    extractUrlsWithIndices(
      text: string,
      options?: { extractUrlsWithoutProtocol: boolean },
    ): { url: string; indices: [number, number] }[];
    parseTweet(text: string): { weightedLength: number };
  };
  export default twitter;
}
