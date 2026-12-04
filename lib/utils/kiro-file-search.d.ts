/**
 * kiro-file-search — 自有工作区文件补全扫描器（0.9.25 Phase C2）。
 *
 * 替代 host file-reference-local（0.2.2 插件行依赖）——@ 补全不再依赖任何
 * host 插件。有界深度 walk + 排除目录 + 相关性排序（前缀 > 子串 > 子序列）。
 *
 * @module @damomoashidamomo/dsh-kiro/utils/kiro-file-search
 */
export interface FileSearchItem {
    /** 插入文本（相对路径 + 尾空格）。 */
    readonly insert: string;
    readonly label: string;
    readonly hint: string;
}
/** @ 补全：返回工作区内与 query 匹配的文件/目录（最多 30 个）。 */
export declare function searchWorkspaceFiles(cwd: string, query: string): FileSearchItem[];
