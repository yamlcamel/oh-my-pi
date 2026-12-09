# Providers

Providers are the model backends `omp` can route requests to: the bundled GitHub Copilot, Cursor, and Factory Droid providers, the internal `local` (on-device models) and `web` (hosted web search) providers, custom `models.yml` providers, and providers registered by extensions.

A **provider** is the account or backend namespace, such as `github-copilot`, `cursor`, `factory-droid`, or a custom `models.yml` ID. A **model** is a concrete model under that provider, selected as `provider/model-id`, such as `github-copilot/gpt-6.1-sol`. Disabling a provider removes every model under it from selection; if you only want to narrow individual models, use model settings instead.

This page covers how providers become available, how credentials are resolved, the provider/environment-variable map, disabling providers, and custom providers. For endpoint-specific request, reasoning, tool, stream, usage, and retry constraints, see [Provider endpoint constraints](./provider-endpoint-constraints.md). For model selection and the full `models.yml` schema, see [Model and Provider Configuration](./models.md). For config-file locations and merge precedence, see [Settings](./settings.md). For credential storage and login flows in depth, see [Secrets and credentials](./secrets.md). For the complete environment-variable reference, see [Environment variables](./environment-variables.md). For the on-device `local` model catalog, see [Local models](./local-models.md). For context-file discovery providers, see [Context files](./context-files.md).

## How `omp` decides a provider is available

The model registry composes these sources:

1. The bundled model catalog.
2. Custom provider and model entries from the active agent directory's `models.yml` (default: `~/.omp/agent/models.yml`).
3. Cached and runtime-discovered models for discovery-enabled providers.
4. Providers and models registered by extensions, including extension-owned discovery.

Startup loads configuration and cached discovery metadata without waiting for every endpoint. Online refresh fills discovery-backed catalogs afterward. Successful authoritative discovery can replace bundled provider rows; explicit custom models and overrides are reapplied to the discovered catalog. Broker-backed gateway mode ignores local `models.yml` routing, credentials, and custom models.

The registry can hold a model even when it is not currently selectable. A model becomes **available** only when both conditions hold:

1. its provider ID is **not** in the effective `disabledProviders` list; **and**
2. the provider is either **keyless** (the internal `local` and `web` providers, or a custom provider with `auth: none`) **or** has configured authentication.

Availability is a fast configuration check, not a credential validation request: it does not execute command-backed keys or refresh OAuth tokens. An invalid configured key can therefore appear available and fail at inference.

`disabledProviders` is checked _before_ credentials. If a provider ID is disabled, no stored key, OAuth session, environment variable, `.env` entry, or `models.yml` `apiKey` will make it selectable — the provider's models are dropped from availability regardless of credentials. Removing the ID from the effective list restores them.

## Credentials and precedence

When a provider needs an API key, `omp` resolves it in this order (first match wins):

1. **Runtime override**: a key supplied for the current process, for example CLI `--api-key`. Never persisted.
2. **`models.yml` config key**: an `apiKey` pinned on a custom provider, registered as a config-sourced bearer. This deliberately beats stored OAuth, so a key supplied for a custom `baseUrl` or gateway is honored instead of forwarding an upstream OAuth token the proxy would reject.
3. **Stored OAuth credential**: refreshed when needed; multiple accounts are ranked and rotated automatically. For providers with organization-scoped identities (Factory Droid), each organization counts as its own account: one email belonging to two organizations can log in once per organization, and rotation treats them as two accounts.
4. **Login-sourced stored API key**: an API-key credential saved by a successful `/login`.
5. **Extension config fallback**: an extension provider registered with both an `apiKey` reference and an OAuth/login flow ranks that reference below stored OAuth and login keys.
6. **Provider environment variable**: including values loaded from `.env` files (see [the env-var table](#environment-variables-and-env-files)).
7. **Other stored API key**: for example, a broker-migrated key. This is a last resort so an explicit environment variable wins.

Local credentials live in the active auth store (default: `~/.omp/agent/agent.db`); broker mode uses the configured shared auth broker. Named profiles and Linux XDG layouts can relocate the store. In the default profile, `PI_CODING_AGENT_DIR` overrides the agent directory. See [Settings](./settings.md) and [Secrets and credentials](./secrets.md) for path resolution.

### Credential storage

Credentials in `agent.db` can be encrypted (AES-256-GCM, a fresh salt per credential) under a master key kept in the OS credential vault: macOS Keychain, Windows Credential Manager, or a Secret Service keyring on Linux. By default a store keeps its mode: an existing unencrypted store stays unencrypted, an encrypted one keeps encrypting, and a fresh store encrypts when the vault answers without prompting. Headless hosts (SSH sessions, CI, Linux without a display) never use the vault on their own. Set `auth.encrypt: true` in `config.yml` (or `OMP_AUTH_ENCRYPT=1`) to encrypt new credentials, or `false` to stop: the next start decrypts the credentials already encrypted (one last vault read), after which omp no longer touches the vault. Copying `agent.db` to another machine leaves its encrypted credentials unreadable there unless that machine gets the same key: `omp auth key` prints it, and `omp auth key -` reads one from stdin, stores it in the vault, and re-encrypts the machine's credentials under it (`omp auth key | ssh host omp auth key -`). In broker mode, the broker host encrypts its own store.

### OAuth vs API key, and provider-scoped logins

Logins are **provider-scoped**: authenticating `github-copilot` does not authenticate `cursor`, and each provider tracks its own credentials. A disabled provider stays disabled even with valid stored auth.

Use the interactive slash commands inside a session:

- `/login` — opens the OAuth/key selector. It lists GitHub Copilot, Cursor, and Factory Droid. `/login <provider>` jumps straight to one provider (e.g. `/login github-copilot`); for an OAuth flow that needs a pasted callback, run `/login <redirect-url>` to complete it.
- `/logout` — opens the provider selector to remove stored credentials.

Outside a session, `omp login [<provider>]` runs the same login from the terminal, including extension-registered providers: it prints the auth URL (and opens it in your browser), reads any prompts from stdin, and saves to the same store sessions use — local `agent.db`, or the configured auth broker. Without a provider it shows a numbered picker. Successful login refreshes that provider's model catalog online so newly unlocked models are visible.

For headless or remote setups backed by a shared auth broker, the CLI exposes `omp auth-broker login <provider>` / `omp auth-broker logout` (and `status`, `list`, `import`, `migrate`). See [Secrets and credentials](./secrets.md) for the broker model.

When a model has no credentials, `omp` tells you to run `/login` or set the provider's environment variable.

### Pinning a key in `models.yml`

A custom provider's `apiKey` is resolved as **environment-variable-name-or-literal**: if the value names an exact-case environment variable with a non-empty value, that value is used; otherwise the string itself is the key. Prefixing the value with `!` runs it as a shell command and uses the trimmed stdout (see [Model and Provider Configuration](./models.md) for the full value syntax).

```yaml
# ~/.omp/agent/models.yml
providers:
   my-gateway:
      baseUrl: https://gateway.example.com/v1
      api: openai-completions
      apiKey: MY_GATEWAY_API_KEY # reads this env var if set, else literal text
      models:
         - id: claude-sonnet
           name: Claude Sonnet via Gateway
           contextWindow: 200000
           maxTokens: 8192
```

If `authHeader: true` is set on a custom provider, the resolved key is injected as an `Authorization: Bearer <key>` header on every request to that provider.

## Environment variables and `.env` files

The variables below supply credentials after runtime/config overrides and stored OAuth/login credentials. Providers authenticated only through login may have no key variable. Ordinary fallback names come from catalog provider KDL; auth policies can override them with ordered names or computed resolvers.

| Provider ID      | Environment variable(s)                                              |
| ---------------- | -------------------------------------------------------------------- |
| `github-copilot` | `COPILOT_GITHUB_TOKEN`                                               |
| `cursor`         | `CURSOR_ACCESS_TOKEN` (model discovery also reads `CURSOR_API_KEY`) |
| `factory-droid`  | none — use `/login factory-droid`                                    |

`github-copilot`, `cursor`, and `factory-droid` are normally reached through `/login`. The internal `local` and `web` providers need no credentials. Custom `models.yml` providers name their own variable through `apiKey` (see [Pinning a key in `models.yml`](#pinning-a-key-in-modelsyml)). See [Environment variables](./environment-variables.md) for search-tool and configuration variables not listed here.

### `.env` discovery and precedence

`omp` eagerly loads four `.env` files into the process environment before provider lookup. For each variable, the first **non-empty** source wins. Effective precedence, high to low:

1. Non-empty values already in the process environment.
2. `<project>/.env`
3. The active agent directory's `.env` (default: `~/.omp/agent/.env`).
4. The active config root's `.env` (default: `~/.omp/.env`).
5. `~/.env`

Existing non-empty process values are not overwritten; empty values can be filled by a later file. A non-empty project value beats the agent, config-root, and home files. Named profiles use their own config root and agent directory. Bun may also preload project dotenv variants before this loader; values already present are treated as process values.

Project-local `.env` is the simplest way to make one repository use a project-specific gateway, key, or local endpoint:

```dotenv
# <project>/.env
COPILOT_GITHUB_TOKEN=ghu_...
MY_GATEWAY_API_KEY=sk-...
```

`.env` files use Node's `parseEnv` grammar, including comments, quoted/multiline values, and `export` prefixes. After parsing:

- keys must match `[A-Za-z_][A-Za-z0-9_]*` — other names are dropped;
- values containing a NUL byte are dropped;
- an `OMP_`-prefixed key is mirrored to the matching `PI_` name, overriding a same-file `PI_` entry.

## Disabling model providers

Use the `disabledProviders` setting to remove a provider's models from selection:

```yaml
# ~/.omp/agent/config.yml or <project>/.omp/config.yml
disabledProviders:
   - cursor
   - factory-droid
```

Provider IDs are matched exactly.

`disabledProviders` applies uniformly to:

- bundled catalog providers;
- custom `models.yml` providers;
- runtime-discovered provider models;
- extension-registered providers.

Disabling a provider does not delete its stored credentials — re-enable it by removing its ID from the effective list.

## Project-specific provider control

Project settings live in `<project>/.omp/config.yml`. Use them when one repository must allow or hide a different provider set than your global default:

```yaml
# <project>/.omp/config.yml
disabledProviders:
   - cursor
   - my-gateway
```

Settings arrays are **replaced** wholesale by the higher-precedence layer, not merged or appended. If the global file disables three providers and the project file disables one, the project sees only the project list:

```yaml
# ~/.omp/agent/config.yml
disabledProviders:
   - cursor
   - factory-droid
   - my-gateway

# <project>/.omp/config.yml
disabledProviders:
   - github-copilot
```

Effective result inside the project:

```json
["github-copilot"]
```

The project array re-enables `cursor`, `factory-droid`, and `my-gateway` for sessions launched from that project. If you want a project to _add_ to the global set, repeat the global IDs in the project file. See [Settings](./settings.md) for the full precedence chain, including `--config` overlays and runtime overrides.

## Path-scoped `disabledProviders`

`disabledProviders` can mix plain string entries (apply everywhere) with path-scoped entries (apply only when the current working directory matches a configured path):

```yaml
disabledProviders:
   - factory-droid
   - path: ~/projects/sensitive
     providers:
        - cursor
        - my-gateway
   - paths:
        - ~/projects/client-a
        - ~/projects/client-b
     values:
        - github-copilot
```

- Bare string entries always apply.
- A scoped entry applies when the current working directory **is** the configured path or sits **under** it. `~` expands to the home directory.
- Accepted path keys: `path`, `paths`, `pathPrefix`, `pathPrefixes`.
- Accepted value keys: `providers`, `values`, `items`.

For the example above:

- `factory-droid` is disabled everywhere.
- `cursor` and `my-gateway` are additionally disabled under `~/projects/sensitive`.
- `github-copilot` is additionally disabled under `~/projects/client-a` and `~/projects/client-b`.

Path scopes are resolved **after** the settings merge. Because a higher-precedence layer replaces the whole array, a project-level `disabledProviders` array drops any scoped entries that only existed in the global array. `enabledModels` also supports this form. See [Settings](./settings.md) for details.

## Provider IDs vs discovery provider IDs

`disabledProviders` uses a **single shared ID namespace** that gates two different subsystems:

- **Model providers** — the backends on this page (`github-copilot`, `cursor`, `factory-droid`, a custom `models.yml` ID, …). Disabling one removes its models from selection.
- **Discovery providers** — sources of context files, MCP servers, commands, skills, hooks, tools, prompts, and settings. Disabling one stops that source from contributing capability items.

| Entry type            | Examples                                                                      | Effect                                                          |
| --------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Model provider ID     | `github-copilot`, `cursor`, `factory-droid`, `my-gateway`                     | Removes that provider's models from availability.               |
| Discovery provider ID | `native`, `claude`, `codex`, `agents`, `opencode`                           | Stops that discovery source from contributing capability items. |

Watch the related names: discovery provider IDs such as `claude` or `codex` name config sources, not model providers. Use discovery IDs only when you intend to disable an entire config source. See [Context files](./context-files.md) for the discovery-provider side.

## Custom providers in `models.yml`

Custom providers live in `~/.omp/agent/models.yml` under `providers:`. A provider ID defined there participates in the same selection, credential resolution, and `disabledProviders` rules as built-in providers.

Minimal OpenAI-compatible provider:

```yaml
providers:
   my-openai-compatible:
      baseUrl: https://api.example.com/v1
      api: openai-completions
      apiKey: MY_OPENAI_COMPATIBLE_KEY # env-var-name or literal
      models:
         - id: fast-chat
           name: Fast Chat
           contextWindow: 128000
           maxTokens: 8192
```

Keyless local provider (no credentials required):

```yaml
providers:
   local-proxy:
      baseUrl: http://127.0.0.1:4000/v1
      api: openai-completions
      auth: none
      models:
         - id: local-model
           name: Local Model
           contextWindow: 32768
           maxTokens: 4096
```

Discovery-enabled provider (models fetched from the endpoint at runtime):

```yaml
providers:
   team-proxy:
      baseUrl: https://models.example.com/v1
      apiKey: TEAM_PROXY_API_KEY
      authHeader: true # send Authorization: Bearer <resolved key>
      disableStrictTools: true
      discovery:
         type: proxy
```

For the full schema, all allowed `api` values, discovery `type`s, model overrides, and equivalence settings, see [Model and Provider Configuration](./models.md).

To disable a custom provider, list its ID exactly:

```yaml
disabledProviders:
   - my-openai-compatible
   - team-proxy
```

## Troubleshooting

**A provider's models are not selectable.** Confirm the provider has credentials (`/login <provider>`, an exported environment variable, or a `models.yml` `apiKey`) and that its ID is not in the effective `disabledProviders` list. Remember the rule: not disabled **and** (keyless **or** has credentials). A discovery-enabled endpoint must respond to populate discovery initially; cached catalog rows may remain visible later, but inference still needs the endpoint.

**The wrong key is being used (a stale key from `.env`).** Resolution favors runtime `--api-key`, then a `models.yml` config key, stored OAuth, a key saved by `/login`, extension config fallbacks, environment or `.env`, and other stored API keys. A non-empty process environment variable also beats every `.env` file, and a non-empty `<project>/.env` value beats `~/.env`. If an unexpected key wins, check for an exported shell variable and the four `.env` files in precedence order, and clear the one that should not apply.

**A provider still appears even though I disabled it.** `disabledProviders` arrays are replaced, not merged: a project `<project>/.omp/config.yml` array fully overrides the global one. Verify the _effective_ list for the directory you are in (path-scoped entries only apply at or under their configured path), and confirm the ID is spelled exactly. Use `omp config get disabledProviders` to inspect the merged value (see [Settings](./settings.md)).

**A discovery provider name had no effect on models (or vice-versa).** The ID namespace is shared. `codex`, `claude`, `native`, and `agents` are discovery-source IDs; `github-copilot`, `cursor`, and `factory-droid` are model providers. Make sure you are disabling the right kind of provider.

**A custom `models.yml` provider does not load.** A YAML or schema error makes the registry skip the custom file. Validate the file with `omp models` (use `omp models find <substr>` to scope it to one provider). A provider with custom `models` needs `baseUrl`, authentication (`apiKey`, unless `auth: none` or `auth: oauth`), and `api` at provider level or on every model. A provider with no models is also valid when it defines at least one supported override (`baseUrl`, `headers`, `apiKey`, `auth: none`, `compat`, `disableStrictTools`, `remoteCompaction`, `modelOverrides`, or `discovery`). Discovery providers may omit `models`, but need provider-level `api` unless `discovery.type` is `proxy`. See [Model and Provider Configuration](./models.md).
