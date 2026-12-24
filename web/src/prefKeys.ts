// pattern: Functional Core
// The localStorage keys and strings of the stored preferences, [off, on] for
// one that is on or off. Users' browsers already hold these exact strings, so
// none of them may change: a different string reads as unknown, falls back,
// and overwrites the user's choice.

export const SIDEBAR_STORAGE_KEY = "pkm:sidebar";
export const SIDEBAR_VALUES = ["open", "collapsed"] as const;

export const BLOCK_STAMPS_STORAGE_KEY = "pkm:block-stamps";
export const BLOCK_STAMPS_VALUES = ["off", "on"] as const;

export const DUE_STRIP_STORAGE_KEY = "pkm:due-strip";
export const DUE_STRIP_VALUES = ["open", "folded"] as const;

export const TODOS_SORT_STORAGE_KEY = "pkm:todos-sort";
export const TODOS_SORT_VALUES = ["topic", "due"] as const;
