// Ergonomic names for the response shapes. These are now generated
// from the server's Pydantic response models (see server
// src/pkm/contracts/responses.py),
// flow through openapi.json into types.d.ts, and are guarded against drift by
// server/tests/test_openapi_sync.py. This module only re-exports the generated
// schemas under their short names — do not hand-edit the shapes here.
import type { components, operations } from "./types";

type Schemas = components["schemas"];

export type PageMeta = Schemas["PageMeta"];
export type BlockNode = Schemas["BlockNode"];
export type BacklinkItem = Schemas["BacklinkItem"];
export type BacklinkGroup = Schemas["BacklinkGroup"];
export type Backlinks = Schemas["Backlinks"];
export type BlockRefText = Schemas["BlockRefText"];
export type BlockRefsPayload = Schemas["BlockRefsPayload"];
export type BlockBacklinksPayload = Schemas["BlockBacklinksPayload"];
export type PagePayload = Schemas["PagePayload"];

export type BlockGroup = Schemas["BlockGroup"];
export type QueryGroup = Schemas["QueryGroup"];
export type GroupsPayload = Schemas["GroupsPayload"];

export type QueryRecordsPayload = Schemas["QueryRecordsPayload"];
export type QueryRecordModel = Schemas["QueryRecordModel"];
export type RecordCell = Schemas["RecordCell"];
export type KeyStat = Schemas["KeyStat"];

export type JournalDay = Schemas["JournalDay"];
export type JournalPayload = Schemas["JournalPayload"];

export type CurrentWorkPage = Schemas["CurrentWorkPage"];
export type CurrentWorkPayload = Schemas["CurrentWorkPayload"];
export type WorkCluster = Schemas["WorkCluster"];
export type WorkClustersPayload = Schemas["WorkClustersPayload"];
export type WorkDays = WorkClustersPayload["days"];
export type WorkLine = Schemas["WorkLine"];

export type SearchPageHit = Schemas["SearchPageHit"];
export type SearchBlockHit = Schemas["SearchBlockHit"];
export type SearchPayload = Schemas["SearchPayload"];

export type TitlesPayload = Schemas["TitlesPayload"];

export type TodoItem = Schemas["TodoItem"];
export type TodoGroup = Schemas["TodoGroup"];
export type TodosPayload = Schemas["TodosPayload"];
export type TodoStatus = NonNullable<
  NonNullable<
    operations["todos_api_todos_get"]["parameters"]["query"]
  >["status"]>;

export type SidebarNavEntry = Schemas["SidebarNavEntry"];
export type SidebarNavPayload = Schemas["SidebarNavPayload"];

export type DescribeStatusPayload = Schemas["DescribeStatusPayload"];
export type BackupJobStatus = Schemas["BackupJobStatus"];

export type AssetRef = Schemas["AssetRef"];
export type AssetSearchItem = Schemas["AssetSearchItem"];
export type AssetSearchPayload = Schemas["AssetSearchPayload"];

export type GoodlinksArticle = Schemas["GoodlinksArticle"];
export type GoodlinksLink = Schemas["GoodlinksLink"];

export type OpsAck = Schemas["OpsAck"];
export type SkippedOp = Schemas["SkippedOp"];
export type OpBatch = Schemas["OpBatch"];
