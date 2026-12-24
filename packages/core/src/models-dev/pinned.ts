/** Where the bundled model list comes from. Written by script/update-models-snapshot.ts. */
export const PINNED = {
  url: "https://models.opencode.ai/experimental/v2.0/api.json?type=chat,decision,image,video,realtime,embedding,transcription&include=openai-codex,openai-chatgpt",
  fetched: "2026-12-24T18:26:31Z",
  /** SHA-256 of the list as published, and of snapshot.txt, which leaves out the fields judecode never reads. */
  published: "15b36dd5d509f98b10ac6808db275315a7c312c662199cca65ee17f8ae47e7ec",
  bundled: "83680bc82827bd0bd87936b0876bd8f668a3ac631daf3d81920663b6953298a3",
}
