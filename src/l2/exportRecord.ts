import type { ExportFormat } from '../shared/types/export.js';
import type { SourceTurnStatus } from './quality.js';

export interface ExportAttachmentIssue {
    resourceId: string;
    name: string;
    sourceUrl?: string;
    code: string;
    httpStatus?: number;
}

export interface ExportRecord {
    /** First successful folder document name, without extension; stable across title changes. */
    folderBaseName?: string;
    exportedAt: number;
    format: ExportFormat;
    /** Whether attachment acquisition was requested; absent legacy values provide no coverage guarantee. */
    includeAssets?: boolean;
    status: 'ok' | 'partial';
    /** Exported from preserved local history after the cloud source confirmed remote deletion. */
    exportedFromLocal?: boolean;
    chatTime?: number;
    otherContentMissing?: boolean;
    sourceTurn?: SourceTurnStatus;
    attachmentIssues?: readonly ExportAttachmentIssue[];
}
