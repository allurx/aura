/*
 * Copyright 2025 allurx
 * SPDX-License-Identifier: Apache-2.0
 */

export type BookFormat = "txt" | "epub";

export const BOOK_FILE_ACCEPT = ".txt,.epub";

/**
 * 文件扩展名用于选择解析器；实际内容仍由各解析器验证。
 */
export function getBookFormat(name: string): BookFormat | undefined {
    const dot = name.lastIndexOf(".");
    if (dot < 0) return undefined;
    const extension = name.slice(dot + 1).toLowerCase();
    if (extension === "txt" || extension === "epub") return extension;
    return undefined;
}

/**
 * 去掉支持的格式后缀后若只剩空白，保留完整文件名供识别和搜索。
 */
export function getBookTitle(name: string): string {
    const title = name.replace(/\.(?:txt|epub)$/i, "");
    return title.trim() ? title : name;
}
