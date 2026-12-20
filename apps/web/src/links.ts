import config from "../../../homebase.config.json";

// The project's pages on GitHub. The repository is named once, in homebase.config.json.
export const REPOSITORY_URL = `https://github.com/${config.repository}`;
export const docUrl = (name: "self-hosting" | "quick-capture" | "claude-connector") => `${REPOSITORY_URL}/blob/main/docs/${name}.md`;
