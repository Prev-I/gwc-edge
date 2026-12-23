// Starts the g1-guard workflow every hour from a Cloudflare Cron Trigger,
// because GitHub drops most of its scheduled runs (docs/operations.md, "The
// guard's trigger"). It decides nothing: the workflow reads the quotas and
// switches G1 off. A Worker of its own, so gwc-edge never holds the token.
//
// GITHUB_TOKEN       secret: a fine-grained token, this repository only,
//                    Actions read and write
// GITHUB_REPOSITORY  owner/name

/** Milliseconds before the second and the third attempt. */
export const RETRY_AFTER = [5_000, 30_000];
const TIMEOUT = 10_000;

/** Start the workflow. Throws when GitHub does not accept, so that the cron
 * run is shown as failed. The error never holds the token. */
export async function trigger(env, { fetch = globalThis.fetch, sleep = wait } = {}) {
  if (!env.GITHUB_TOKEN) throw new Error("the secret GITHUB_TOKEN is not set");
  const url = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/g1-guard.yml/dispatches`;
  for (let attempt = 0; ; attempt++) {
    let failure;
    try {
      const reply = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          "User-Agent": "g1-guard-trigger",
        },
        body: JSON.stringify({ ref: "main" }),
        // A moved repository is a failure to look into, not to follow.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (reply.ok) return reply.status;
      failure = `HTTP ${reply.status}`;
      // Asking again does not mend a refusal: token, repository or workflow.
      if (reply.status < 500 && reply.status !== 429) attempt = RETRY_AFTER.length;
    } catch (e) {
      failure = e.name; // not the message: it can quote a header
    }
    if (attempt >= RETRY_AFTER.length) throw new Error(`g1-guard was not started: ${failure}`);
    await sleep(RETRY_AFTER[attempt]);
  }
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

export default {
  async scheduled(_event, env) {
    try {
      console.log(JSON.stringify({ event: "guard_started", status: await trigger(env) }));
    } catch (e) {
      console.error(JSON.stringify({ level: "error", event: "guard_not_started", error: e.message }));
      throw e;
    }
  },
};
