// pattern: Imperative Shell
// Popovers for /files cards: which blocks reference an asset,
// and its description / describe error. Chrome, clamping and dismissal come
// from the shared Popover shell.
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { apiGet } from "../api/typedClient";
import { BacklinkGroupList } from "../components/BacklinkGroupList";
import { pagePath } from "../paths";
import { Popover } from "../Popover";
import { refGroups, refUidChunks } from "./filesCore";
import type { AssetRefGroup } from "../components/groups";
import type { AssetRef } from "./filesCore";

export function FileRefsPopover({ refs, anchor, onClose }: {
  refs: readonly AssetRef[]; anchor: Element; onClose: () => void;
}) {
  const navigate = useNavigate();
  const [groups, setGroups] = useState<AssetRefGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setGroups(null);
    setError(null);
    Promise.all(refUidChunks(refs).map((uids) =>
      apiGet("/api/block-refs", { query: { uids: uids.join(",") } })))
      .then((payloads) => {
        if (cancelled) return;
        const texts: Parameters<typeof refGroups>[1] = {};
        for (const p of payloads) Object.assign(texts, p.block_ref_texts);
        setGroups(refGroups(refs, texts));
      })
      .catch((fetchFailure: unknown) => {
        // Text is decoration; the refs themselves came with the search
        // payload, so degrade to placeholder rows instead of nothing.
        if (cancelled) return;
        setError(String(fetchFailure));
        setGroups(refGroups(refs, {}));
      });
    return () => { cancelled = true; };
  }, [refs]);

  return (
    <Popover label="References" anchor={anchor} onClose={onClose}
             remeasure={[groups, error]}>
      {error !== null && (
        <p className="error">Could not load block text: {error}</p>
      )}
      {groups === null && error === null && (
        <p className="loading">Loading…</p>
      )}
      {groups !== null && (
        <BacklinkGroupList groups={groups}
          onNavigate={(pageTitle, uid) => {
            onClose();
            void navigate(`${pagePath(pageTitle)}#${uid}`);
          }} />
      )}
    </Popover>
  );
}

export function FileDescriptionPopover({ label, text, anchor, onClose }: {
  label: string; text: string; anchor: Element; onClose: () => void;
}) {
  return (
    <Popover label={label} anchor={anchor} onClose={onClose}
             remeasure={[text]}>
      <p className="file-popover-text">{text}</p>
    </Popover>
  );
}
