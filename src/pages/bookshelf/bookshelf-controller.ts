/*
 * Copyright 2025 allurx
 * SPDX-License-Identifier: Apache-2.0
 */

import HeaderUi from "./header/header-ui";
import NavUi from "./nav/nav-ui";
import BookListUi, { type BookListEmptyState, type BookListPosition } from "./book-list/book-list-ui";
import BookshelfUi, { type BookOperationScope } from "./bookshelf-ui";
import { BookExportError, createBookArchive } from "./book-export";
import {
    BookImportError,
    BookSelectionChangedError,
    clearBookshelf,
    deleteBook,
    getBookSummaries,
    getBookExport,
    getBooksExport,
    importBooks,
    moveBook,
    type BookImportResult,
    type BookSummary,
} from "./bookshelf-service";
import { bookshelfSession } from "./bookshelf-state";
import { resetData } from "./reset-data";
import { DEFAULT_CATEGORY_ID, getCategory } from "@/domain/category/category";
import { bind, run } from "@/utils/event-util";
import { assertExists } from "@/utils/assert-util";
import { createBookshelfSettings } from "@/settings/definitions/setting-catalog";
import SettingController from "@/settings/setting-controller";
import { PageName } from "@/constants/page-name";
import OperationError from "@/errors/operation-error";
import { BOOK_FILE_ACCEPT, getBookFormat, getBookTitle } from "@/domain/file/book-format";
import { createErrorContent } from "@/components/dialog/error-content";
import { DatabaseFormatError } from "@/database/database";

// 弹窗标题固定在滚动区外。长文件名放入正文，为失败原因和操作按钮留出空间。
const MAX_IMPORT_HEADING_NAME_LENGTH = 48;

/**
 * 一次导入的可读结果、恢复建议和逐文件技术详情，供结果与刷新失败提示共用。
 */
interface ImportFeedback {
    details: string;
    recovery: string;
    diagnostics: string[];
}

/**
 * 编排书架筛选、数据操作与页面外观，并在异步渲染前核对页面生命周期。
 */
export default class BookshelfController {
    private readonly headerUi: HeaderUi;
    private readonly navUi: NavUi;
    private readonly bookListUi: BookListUi;
    private readonly bookshelfUi: BookshelfUi;
    private readonly settingController: SettingController;
    private signal!: AbortSignal;
    // null 表示摘要尚未读取成功，不能将其当作空书架。
    private books: BookSummary[] | null = null;
    private refreshVersion = 0;
    // 等待确认对话框期间也保持互斥，避免重复确认或并行写入。
    private busy = false;

    /**
     * 组装书架 UI、页面主题与书籍操作。
     * @param onReadBook - 将选定书籍 ID 交给页面外部的阅读路由
     */
    public constructor(
        bookshelfRoot: HTMLElement,
        private readonly onReadBook: (bookId: string) => void
    ) {
        // 按页面区域创建 UI，书籍内容区独立滚动并保存浏览位置。
        this.headerUi = new HeaderUi(assertExists(bookshelfRoot.querySelector<HTMLElement>("#header")));
        this.navUi = new NavUi(assertExists(bookshelfRoot.querySelector<HTMLElement>("#nav")));
        this.bookListUi = new BookListUi(assertExists(bookshelfRoot.querySelector<HTMLElement>("#book-list")));
        this.bookshelfUi = new BookshelfUi(bookshelfRoot);
        assertExists(bookshelfRoot.querySelector<HTMLInputElement>("#book-input")).accept = BOOK_FILE_ACCEPT;

        // 书架外观独立保存，阅读排版仍由阅读器设置。
        this.settingController = new SettingController({
            pageName: PageName.BOOKSHELF,
            container: this.bookshelfUi.root,
            opener: this.headerUi.settingButton,
            settings: createBookshelfSettings(this.bookshelfUi.root, this.bookListUi.root),
        });
    }

    /**
     * 先同步恢复外观，再加载领域摘要和会话内浏览位置。
     */
    public async init(signal: AbortSignal): Promise<void> {
        // 外观和资源清理先同步就位，避免异步数据加载期间显示默认样式。
        this.signal = signal;
        this.settingController.init(signal);
        this.bookshelfUi.bindLifecycle(signal);

        // 读取期间仍可修改筛选；首次成功后的恢复使用当时的会话位置。
        this.navUi.renderNav(bookshelfSession.categoryId);
        this.bindEvent(signal);
        this.renderBooks();

        await this.refreshBooks();
    }

    /**
     * 异步边界之后重新读取生命周期状态。
     */
    private isActive(): boolean {
        return !this.signal.aborted;
    }

    /**
     * 保存书架位置后通过既有路由进入阅读器。
     */
    private readBook(bookId: string): void {
        if (!this.isActive() || this.busy) return;
        bookshelfSession.position = this.bookListUi.capturePosition();
        bookshelfSession.focusBookId = bookId;
        this.onReadBook(bookId);
    }

    /**
     * 在重新读取期间允许切换分类，响应只更新最新请求且按当前筛选渲染。
     */
    private async refreshBooks(): Promise<void> {
        const books = await this.readBooks();
        if (books) this.presentBooks(books);
    }

    /**
     * 读取当前摘要；与呈现分开，使导入结束可先恢复原入口焦点，再挂载新书卡。
     */
    private async readBooks(): Promise<BookSummary[] | null> {
        const version = ++this.refreshVersion;
        const firstLoad = this.books === null;
        if (firstLoad) this.bookListUi.renderLoadState("loading");
        try {
            const books = await getBookSummaries();
            return this.isActive() && version === this.refreshVersion ? books : null;
        } catch (error) {
            if (error instanceof DatabaseFormatError) {
                if (this.isActive() && version === this.refreshVersion) {
                    this.books = null;
                    this.renderBooks();
                    this.bookListUi.renderLoadState("error", {
                        ...createErrorContent(error),
                        canReset: !error.newer,
                    });
                }
                return null;
            }
            // 已有摘要仍可保留；首次读取失败则提供原位重试，错误继续进入统一提示。
            if (this.isActive() && version === this.refreshVersion && this.books === null)
                this.bookListUi.renderLoadState("error");
            throw this.createRefreshError(error);
        }
    }

    /**
     * 读取期间的筛选变化已经更新会话，呈现时按最新筛选和内容位置恢复。
     */
    private presentBooks(books: BookSummary[]): void {
        if (!this.isActive()) return;
        const firstLoad = this.books === null;
        this.books = books;
        try {
            this.renderBooks(firstLoad ? bookshelfSession.position : undefined);
            if (firstLoad) this.bookListUi.restoreBookFocus(bookshelfSession.focusBookId);
        } catch (error) {
            throw this.createRefreshError(error);
        }
    }

    /**
     * 摘要读取或呈现失败都保留原始原因，并明确当前列表可能尚未更新。
     */
    private createRefreshError(error: unknown): OperationError {
        if (error instanceof OperationError) return error;
        return new OperationError(
            "读取书架失败",
            "当前列表可能未更新。",
            error,
            this.books === null ? "请关闭提示后点击“重新读取”。" : "请刷新页面，重新读取书架。"
        );
    }

    /**
     * 数据已提交后，刷新失败只报告列表未更新，保留结果以免用户重复执行。
     */
    private async refreshAfterChange(
        result: string | ImportFeedback,
        refresh: () => void | Promise<void> = () => this.refreshBooks()
    ): Promise<void> {
        try {
            await refresh();
        } catch (error) {
            const feedback = typeof result === "string" ? { details: result, recovery: "", diagnostics: [] } : result;
            throw new OperationError(
                "操作已完成，书架尚未更新",
                feedback.details,
                error,
                feedback.recovery ? `请刷新页面查看书架。${feedback.recovery}` : "请刷新页面查看结果，无需重复操作。",
                feedback.diagnostics
            );
        }
    }

    /**
     * 分类和书名搜索共用全部摘要；位置由列表按内容锚点恢复，null 表示回到顶部。
     */
    private renderBooks(position?: BookListPosition | null): void {
        const category = getCategory(bookshelfSession.categoryId)?.name ?? "全部书籍";
        this.navUi.setActive(bookshelfSession.categoryId);
        if (this.books === null) {
            this.headerUi.render(category, null, bookshelfSession.search);
            return;
        }

        // 分类与搜索共同筛选缓存摘要，始终基于当前会话查询。
        const query = bookshelfSession.search.trim().toLocaleLowerCase();
        const books = this.books.filter(
            ({ book, title }) =>
                (!bookshelfSession.categoryId || book.categoryId === bookshelfSession.categoryId) &&
                title.toLocaleLowerCase().includes(query)
        );

        // 列表、数量与导航选中态使用同一份筛选结果。
        const emptyState: BookListEmptyState = query
            ? "search"
            : bookshelfSession.categoryId && this.books.length > 0
              ? "category"
              : "library";
        this.bookListUi.renderBooks(books, emptyState, position);
        this.headerUi.render(category, books.length, bookshelfSession.search);
    }

    /**
     * 单次批量导入结束后汇总所有结果，继续允许同内容建立不同书籍记录。
     */
    private async importBooks(files: File[]): Promise<void> {
        if (files.length === 0 || this.books === null || this.busy || !this.isActive()) return;

        // 批次开始时确定目标分类，文件接受范围与拒绝原因由导入服务统一判断。
        const categoryId = bookshelfSession.categoryId || DEFAULT_CATEGORY_ID;
        let result: BookImportResult = { books: [], rejectedFiles: [] };
        let report = this.describeImport(result);
        let refreshedBooks: BookSummary[] | null = null;

        // 导入与列表刷新共用忙碌状态，避免结果尚未可见就接受下一次操作。
        this.busy = true;
        try {
            await this.bookshelfUi.runBusy(`正在导入 ${String(files.length)} 个文件…`, async (setStatus) => {
                result = await importBooks(files, categoryId, setStatus);
                report = this.describeImport(result);
                if (result.books.length === 0) return;
                await this.refreshAfterChange(report, async () => {
                    refreshedBooks = await this.readBooks();
                });
            });
            if (!this.isActive()) return;

            // 同一收尾链内先还原入口焦点，再更新列表，避免焦点强制排版刚挂载的整窗书卡。
            await this.refreshAfterChange(report, () => {
                if (refreshedBooks) this.presentBooks(refreshedBooks);
            });

            // 部分跳过用结果对话框展示明细，全成功只提供短暂反馈。
            const skipped = result.rejectedFiles.length;
            if (skipped > 0) {
                const file = files.length === 1 ? result.rejectedFiles[0]?.file : undefined;
                let heading = result.books.length > 0 ? "部分文件未导入" : "文件未导入";
                let details = report.details;
                if (file) {
                    const name = getBookTitle(file.name);
                    if (name.length > MAX_IMPORT_HEADING_NAME_LENGTH) details += `\n文件名：${file.name}`;
                    else heading = getBookFormat(file.name) ? `《${name}》未导入` : `“${name}”未导入`;
                }
                const { title, content } = createErrorContent(
                    new OperationError(heading, details, undefined, report.recovery, report.diagnostics)
                );
                await this.bookshelfUi.dialog.alert(content, { title, confirmBtnText: "知道了", tone: "error" });
            } else {
                this.bookshelfUi.showFeedback(`已导入 ${String(result.books.length)} 本书`);
            }
        } catch (error) {
            if (error instanceof BookImportError && this.isActive()) {
                // 批次结果不依赖刷新成功；两次失败都保留，并标明列表可能尚未更新。
                let cause = error.cause;
                const interrupted = this.describeImport(error.result, error.unfinishedFiles);
                let details = interrupted.details;
                try {
                    await this.refreshBooks();
                } catch (refreshError) {
                    cause = new AggregateError([cause, refreshError], "导入中断且书架刷新失败", { cause });
                    details +=
                        error.result.books.length > 0
                            ? "\n\n书架刷新失败，已导入的书籍仍保留。请重新打开书架。"
                            : "\n\n书架刷新失败，请重新打开书架。";
                }
                if (!this.isActive()) return;

                throw new OperationError("导入已中断", details, cause, interrupted.recovery, interrupted.diagnostics);
            }

            throw error;
        } finally {
            this.busy = false;
        }
    }

    /**
     * 单本拒绝由标题标明书名。批次保留每个结果的归属，书内路径只进入技术详情。
     */
    private describeImport(
        { books, rejectedFiles }: BookImportResult,
        unfinished: readonly File[] = []
    ): ImportFeedback {
        const messages: string[] = [];
        if (books.length > 0) {
            messages.push(
                `已导入 ${String(books.length)} 本书。`,
                `成功：${books.map((book) => book.fileName).join("、")}`
            );
        } else if (rejectedFiles.length > 1 && unfinished.length === 0) {
            messages.push(`所选的 ${String(rejectedFiles.length)} 个文件均未导入。`);
        }
        const single = books.length === 0 && rejectedFiles.length === 1 && unfinished.length === 0;
        const diagnostics: string[] = [];
        const recovery = new Set<string>();
        for (const failure of rejectedFiles) {
            messages.push(single ? failure.reason : `${failure.file.name}：${failure.reason}`);
            if (failure.detail) diagnostics.push(`${failure.file.name}：${failure.detail}`);
            if (failure.recovery) recovery.add(failure.recovery);
        }

        if (unfinished.length > 0) {
            messages.push(`未完成：${unfinished.map((file) => file.name).join("、")}。`);
            recovery.add("请处理导致中断的原因，再重新导入未完成的文件。");
        } else if (rejectedFiles.length > 0 && recovery.size === 0) {
            recovery.add("请按提示处理文件后重新导入。");
        }
        if (books.length > 0 && (rejectedFiles.length > 0 || unfinished.length > 0))
            recovery.add("已导入的书无需重试。");
        return { details: messages.join("\n"), diagnostics, recovery: [...recovery].join("") };
    }

    /**
     * 读取原文件后交给浏览器下载；取消保存由浏览器处理，不改变书架或阅读进度。
     */
    private async exportBook(bookId: string): Promise<void> {
        if (this.busy || !this.isActive()) return;
        this.busy = true;
        try {
            let file: Awaited<ReturnType<typeof getBookExport>>;
            try {
                file = await getBookExport(bookId);
            } catch (error) {
                throw new OperationError(
                    "导出原文件失败",
                    "未读到原文件，下载未开始。",
                    error,
                    "请重新打开书架后再次导出。"
                );
            }
            if (!this.isActive()) return;
            this.bookshelfUi.download(file.source, file.name);
            this.bookshelfUi.showFeedback("原文件已交给浏览器下载");
        } finally {
            this.busy = false;
        }
    }

    /**
     * 删除前明确书名和数据影响，取消后仍停留在原书籍。
     */
    private async deleteBook(bookId: string): Promise<void> {
        if (this.busy || !this.isActive()) return;
        const summary = assertExists(this.books?.find(({ book }) => book.id === bookId));

        // 等待确认期间保持互斥；取消或退出页面都不能继续删除。
        this.busy = true;
        try {
            const confirmed = await this.bookshelfUi.dialog.confirm(
                `确定删除《${summary.title}》吗？阅读进度也会删除。`,
                {
                    title: "删除书籍",
                    confirmBtnText: "删除",
                    destructive: true,
                }
            );
            if (!confirmed || !this.isActive()) return;

            // 删除提交后再刷新列表，成功提示仅投递给仍存活的页面。
            await this.bookshelfUi.runBusy("正在删除书籍…", async () => {
                try {
                    await deleteBook(bookId);
                } catch (error) {
                    throw new OperationError(
                        "删除书籍失败",
                        `未能删除《${summary.title}》。`,
                        error,
                        "请重新打开书架，确认书籍当前状态后再删除。"
                    );
                }
                await this.refreshAfterChange(`已删除《${summary.title}》及其阅读进度。`);
            });
            if (this.isActive()) this.bookshelfUi.showFeedback(`已删除《${summary.title}》`);
        } finally {
            this.busy = false;
        }
    }

    /**
     * 持久化成功后才更新页面摘要与分类勾选，保存失败时保留原归属。
     * @returns 是否接受目标分类；提交成功后即使页面已退出也返回 true
     */
    private async moveBook(bookId: string, categoryId: string): Promise<boolean> {
        if (this.busy || !this.isActive()) return false;
        const summary = assertExists(this.books?.find(({ book }) => book.id === bookId));
        if (summary.book.categoryId === categoryId) return true;
        const category = assertExists(getCategory(categoryId), "Category not found");

        // 先提交领域操作，页面退出只停止渲染，不把已保存结果报告为失败。
        this.busy = true;
        try {
            try {
                await moveBook(bookId, categoryId);
            } catch (error) {
                throw new OperationError(
                    "移动分类失败",
                    `未能将《${summary.title}》移至“${category.name}”。`,
                    error,
                    "请重新打开书架，确认当前分类后再选择。"
                );
            }
            if (!this.isActive()) return true;

            // 持久化结果更新摘要，列表按书籍 ID 更新已有控件。
            this.books = assertExists(this.books).map((item) =>
                item.book.id === bookId ? { ...item, book: { ...item.book, categoryId: category.id } } : item
            );
            // 告知操作入口已保存；后续呈现失败单独报告，不能将已提交结果视为保存失败。
            run(() =>
                this.refreshAfterChange(`《${summary.title}》已移至“${category.name}”。`, () => {
                    this.renderBooks();
                    this.bookshelfUi.showFeedback(`已移至${category.name}`);
                })
            );
            return true;
        } finally {
            this.busy = false;
        }
    }

    /**
     * 重新读取摘要以显示范围总数，搜索结果不参与批量操作的范围计算。
     */
    private async chooseBookOperation(
        action: "clear" | "export"
    ): Promise<{ scope: BookOperationScope; bookIds: readonly string[] } | null> {
        const books = await this.readBooks();
        if (!books || !this.isActive()) return null;

        // 批量操作可能接替首次加载或失败后的重试，确认前就要让列表退出加载状态。
        if (this.books === null) this.presentBooks(books);
        const category = getCategory(bookshelfSession.categoryId);
        const scopes: BookOperationScope[] = [];
        if (category) {
            scopes.push({
                categoryId: category.id,
                name: category.name,
                count: books.filter(({ book }) => book.categoryId === category.id).length,
            });
        }
        scopes.push({ categoryId: null, name: "全部书籍", count: books.length });
        const scope = await this.bookshelfUi.confirmBookOperation(
            action,
            scopes,
            bookshelfSession.search.trim().length > 0
        );
        return scope
            ? {
                  scope,
                  bookIds: books
                      .filter(({ book }) => scope.categoryId === null || book.categoryId === scope.categoryId)
                      .map(({ book }) => book.id),
              }
            : null;
    }

    /**
     * 在选定范围内原子清空书籍与进度，保留其他分类和外观设置。
     */
    private async clearBookshelf(): Promise<void> {
        if (this.busy || !this.isActive()) return;

        this.busy = true;
        try {
            const selection = await this.chooseBookOperation("clear");
            if (!selection || !this.isActive()) return;
            const { scope, bookIds } = selection;

            await this.bookshelfUi.runBusy("正在清空书籍…", async () => {
                let count: number;
                try {
                    count = await clearBookshelf(scope.categoryId, bookIds);
                } catch (error) {
                    throw new OperationError(
                        "清空书籍失败",
                        error instanceof BookSelectionChangedError
                            ? "书籍已变化，本次未删除。"
                            : `未能清空${scope.name}中的书籍和阅读进度。`,
                        error,
                        "请重新确认范围后再清空。"
                    );
                }
                const result = `已清空 ${String(count)} 本书及其阅读进度。`;
                await this.refreshAfterChange(result);
                this.bookshelfUi.showFeedback(result);
            });
        } finally {
            this.busy = false;
        }
    }

    /**
     * 按选定范围读取原文件快照，完整打包后交给浏览器下载，不改变书籍或进度。
     */
    private async exportBooks(): Promise<void> {
        if (this.busy || !this.isActive()) return;

        this.busy = true;
        try {
            const selection = await this.chooseBookOperation("export");
            if (!selection || !this.isActive()) return;
            const { scope } = selection;

            await this.bookshelfUi.runBusy("正在读取原文件…", async (setStatus) => {
                let archive: Blob;
                try {
                    const files = await getBooksExport(scope.categoryId);
                    if (!this.isActive()) return;
                    if (files.length === 0) {
                        this.bookshelfUi.showFeedback("此范围内已没有书籍，未开始下载。");
                        return;
                    }
                    archive = await createBookArchive(files, setStatus, this.signal);
                } catch (error) {
                    if (this.signal.aborted && error === this.signal.reason) return;
                    throw new OperationError(
                        "导出原文件失败",
                        error instanceof BookExportError ? `${error.message}未开始下载。` : "打包未完成，未开始下载。",
                        error,
                        "请重试，或按分类、逐本导出。"
                    );
                }
                if (!this.isActive()) return;
                this.bookshelfUi.download(archive, `Aura-${scope.name}.zip`);
                this.bookshelfUi.showFeedback("ZIP 已交给浏览器下载。");
            });
        } finally {
            this.busy = false;
        }
    }

    /**
     * 确认后删除 Aura 的全部数据，成功才刷新；旧结构导致书架加载失败时也可执行。
     */
    private async resetData(): Promise<void> {
        if (this.busy || !this.isActive()) return;

        this.busy = true;
        try {
            const confirmed = await this.bookshelfUi.confirmDataReset();
            if (!confirmed || !this.isActive()) return;

            await this.bookshelfUi.runBusy("正在重置，完成后自动刷新…", async (setStatus) => {
                await resetData(() => {
                    setStatus("请关闭其他 Aura 标签页或窗口，重置将自动继续…");
                });

                window.location.reload();
            });
        } finally {
            this.busy = false;
        }
    }

    /**
     * 所有页面事件受同一生命周期信号管理。
     */
    private bindEvent(signal: AbortSignal): void {
        // 分类导航更新会话位置，批量管理入口共用互斥操作流程。
        this.navUi.bindEvents(
            {
                category: (categoryId) => {
                    if (this.busy) return;
                    bookshelfSession.categoryId = categoryId;
                    bookshelfSession.position = null;
                    this.renderBooks(null);
                },
                clear: () => this.clearBookshelf(),
                export: () => this.exportBooks(),
                reset: () => this.resetData(),
            },
            signal
        );

        // 查询变化从列表顶部开始，导入和外观入口复用各自的处理流程。
        this.headerUi.bindEvents(
            this.bookListUi.root,
            (query) => {
                bookshelfSession.search = query;
                bookshelfSession.position = null;
                this.renderBooks(null);
            },
            (files) => this.importBooks(files),
            signal
        );

        // 书目操作只传递领域标识，持久化细节由控制器与服务处理。
        this.bookListUi.bindEvents(
            {
                read: (bookId) => {
                    this.readBook(bookId);
                },
                delete: (bookId) => this.deleteBook(bookId),
                move: (bookId, categoryId) => this.moveBook(bookId, categoryId),
                export: (bookId) => this.exportBook(bookId),
                import: () => {
                    if (this.isActive() && !this.busy) this.headerUi.openFilePicker();
                },
                retry: async () => {
                    if (this.isActive() && !this.busy) await this.refreshBooks();
                },
                reset: () => this.resetData(),
            },
            signal
        );

        // 将内容锚点写入内存会话，返回时不依赖旧布局的像素位置。
        bind(
            this.bookListUi.root,
            "scroll",
            () => {
                // 加载和错误提示不是书籍列表，不能覆盖仍待恢复的浏览位置。
                if (this.books !== null) bookshelfSession.position = this.bookListUi.capturePosition();
            },
            { signal, passive: true }
        );
    }
}
