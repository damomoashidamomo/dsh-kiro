/**
 * Legacy settings.yaml reader for the `llm-pi-ai` provider catalog.
 *
 * DSH 0.2.2 removed `settings.yaml` (renamed to `settings.yaml.imported` by
 * dsh-settings' importLegacyDocument) and migrated only some sections into the
 * profile patch document. The `llm-pi-ai` providers block did not migrate, so
 * the /model picker lost its catalog. This reader parses the section straight
 * from the file — a targeted indentation walk, not a general YAML parser.
 *
 * @module @damomoashidamomo/dsh-kiro/utils/settings-legacy
 */
export interface LegacyProviderModel {
    readonly id: string;
    readonly name?: string;
    /** 档位声明（reasoningEfforts 映射的键，如 low/high/max）。 */
    readonly reasoningEfforts?: readonly string[];
}
export interface LegacyProvider {
    readonly displayName?: string;
    readonly models: readonly LegacyProviderModel[];
    /** B2 修复：provider 级连接字段（此前解析器丢失 → 原生路由全失效）。 */
    readonly baseURL?: string;
    readonly api?: string;
    readonly apiKeyEnv?: string;
}
export interface LegacyLlmPiAi {
    readonly providers: Record<string, LegacyProvider>;
}
/**
 * Parse the `llm-pi-ai:` section of a settings.yaml document into the picker
 * catalog shape. Tolerates comments, blank lines, and extra sibling keys;
 * `reasoningEfforts` maps and unknown sub-keys are ignored.
 */
export declare function parseLlmPiAiSection(yaml: string): LegacyLlmPiAi | undefined;
/** The settings document candidates, newest migration state first. */
export declare function settingsDocumentCandidates(dshRoot?: string): readonly string[];
/**
 * Read the llm-pi-ai provider catalog from the settings document. Returns
 * undefined when neither file exists or neither carries the section.
 */
export declare function readLlmPiAiCatalog(dshRoot?: string): LegacyLlmPiAi | undefined;
