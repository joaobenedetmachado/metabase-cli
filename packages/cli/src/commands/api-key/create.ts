import { z } from "zod";

import { ApiKeyCreateInput, CreatedApiKey } from "@metabase/client/domain/api-key";
import { ConfigError, errorMessage, FailedResultError } from "@metabase/client/errors";

import { readProfileRecord, writeProfile } from "../../core/auth/storage";
import { warn } from "../../output/notice";
import { createdApiKeyView, StoredApiKey, storedApiKeyView } from "../../output/views/api-key";
import { renderSummary } from "../../output/render";
import { persistWithWarning } from "../auth/persist";
import { bodyInputFlags } from "../body-flags";
import { connectionFlags, outputFlags, profileFlag } from "../flags";
import { parseOptionalText } from "../parse-text";
import { defineMetabaseCommand } from "../runtime";

const SAVE_AS_PROFILE_FLAG = "--save-as-profile";

export default defineMetabaseCommand({
  meta: { name: "create", description: "Create an API key acting as a member of a group" },
  details: [
    "The JSON body needs `name` and `group_id` (2 is Administrators). No later read returns the key: without --save-as-profile it's printed once, as `unmasked_key` under --json, so store it where it's needed and never paste it into chat. Admins only.",
    "With --save-as-profile, the key is stored the way `mb auth login` stores one, in the OS keychain where available, and only its `masked_key` is printed, with `profile` in place of `unmasked_key` under --json. A name that's already a profile is refused (exit 2) before any key is created. If the key is created but can't be stored, it's printed once on stderr to save by hand, and the command exits 1.",
  ].join("\n\n"),
  docs: "Text output prints the key in the summary line, in the same form as `--json`.",
  requires: ["apiKey.create"],
  args: {
    ...outputFlags,
    ...profileFlag,
    ...connectionFlags,
    ...bodyInputFlags,
    "save-as-profile": {
      type: "string",
      description: "Store the key as a new profile with this name, for the same instance",
    },
  },
  inputSchema: ApiKeyCreateInput,
  outputSchema: z.union([CreatedApiKey, StoredApiKey]),
  examples: [
    'mb api-key create --body \'{"name":"ci","group_id":2}\' --json',
    'mb api-key create --body \'{"name":"ci","group_id":5}\' --save-as-profile ci',
  ],
  async run({ args, ctx, getClient, getResolvedConfig, readBody }) {
    const profile = parseOptionalText(args["save-as-profile"], SAVE_AS_PROFILE_FLAG);
    if (profile === undefined) {
      const body = await readBody({ flag: args.body, file: args.file });
      const client = await getClient();
      const created = await client.apiKey.create(body);
      renderSummary(
        created,
        createdApiKeyView,
        `Created API key ${created.id} "${created.name}": ${created.unmasked_key}`,
        ctx,
      );
      return;
    }

    // Checked before the key exists, so a taken name never leaves a key nobody holds.
    if ((await readProfileRecord(profile)) !== null) {
      throw new ConfigError(
        `profile "${profile}" already exists; pass ${SAVE_AS_PROFILE_FLAG} a name no profile has`,
      );
    }
    const body = await readBody({ flag: args.body, file: args.file });
    const client = await getClient();
    const { url } = await getResolvedConfig();
    const created = await client.apiKey.create(body);
    await storeAsProfile(created, profile, url);

    const { unmasked_key: _unmasked, ...key } = created;
    renderSummary(
      { ...key, profile },
      storedApiKeyView,
      `Created API key ${key.id} "${key.name}" (${key.masked_key}) and stored it as profile "${profile}"`,
      ctx,
    );
  },
});

async function storeAsProfile(created: CreatedApiKey, profile: string, url: string): Promise<void> {
  try {
    // The name was free before the key existed, but another run may have taken it since.
    if ((await readProfileRecord(profile)) !== null) {
      throw new ConfigError(`profile "${profile}" already exists`);
    }
    await persistWithWarning(() => writeProfile({ url, apiKey: created.unmasked_key }, profile));
  } catch (error) {
    warn(
      `API key ${created.id} "${created.name}" could not be stored as profile "${profile}". Save this key now, no later read returns it:\n  ${created.unmasked_key}`,
    );
    throw new FailedResultError(
      `could not store API key ${created.id} as profile "${profile}": ${errorMessage(error)}`,
    );
  }
}
