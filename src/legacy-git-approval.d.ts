export function parseGitAuth(text: string): {
  commitAsk: boolean;
  pushAsk: boolean;
  shas: string[];
};
