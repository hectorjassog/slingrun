export function fixture(response: (url: URL) => { html: string; status: number }): () => void;
