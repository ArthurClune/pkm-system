// pattern: Imperative Shell
// Current Work's "Clusters" view: the pages edited lately, grouped by the
// links written in them. The rule is replica/localApi/clusterCore.ts's.
import { useCallback, useEffect, useState } from "react";
import { apiGet } from "../api/typedClient";
import type { CurrentWorkPage, WorkCluster, WorkClustersPayload,
              WorkDays } from "../api/payloads";
import { BlockRefProvider } from "../components/BlockRefProvider";
import { InlineSegments } from "../components/InlineSegments";
import { PageLink } from "../components/PageLink";
import { tokenizeBlock } from "../grammar/tokenize";
import { useResync } from "../sync/SyncProvider";
import { useStaleGuard } from "../useStaleGuard";

const NO_REFS = {};

const count = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;

export function WorkClusters({ days }: { days: WorkDays }) {
  const [payload, setPayload] = useState<WorkClustersPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const guard = useStaleGuard();

  const load = useCallback(() => {
    const token = guard.begin();
    setError(null);
    apiGet("/api/current-work/clusters", { query: { days: `${days}` } })
      .then((p) => { if (!guard.isStale(token)) setPayload(p); })
      .catch((e: unknown) => {
        if (!guard.isStale(token)) setError(String(e));
      });
  }, [days, guard]);

  useEffect(() => { load(); }, [load]);
  useResync(load);

  if (error) {
    return <p className="error">Could not load the clusters: {error}</p>;
  }
  if (!payload) return <p className="loading">Loading…</p>;
  const { clusters, rest, bulk_pages: bulk } = payload;

  return (
    <BlockRefProvider seed={NO_REFS}>
      {clusters.length === 0 && (
        <p className="empty">
          No pages edited in the last {payload.days} days link to each other.
        </p>
      )}
      {/* a page is in one cluster at most, so its id is the cluster's */}
      {clusters.map((cluster) => (
        <Cluster key={cluster.pages[0].id} cluster={cluster} />
      ))}
      {rest.length > 0 && (
        <section className="current-work-section" aria-label="Not in a cluster">
          <div className="work-cluster-head">
            <h2>Not in a cluster</h2>
            <span className="work-count">{count(rest.length)}</span>
          </div>
          <Pages pages={rest} />
        </section>
      )}
      {bulk > 0 && (
        <p className="empty">
          {count(bulk)} changed only in a bulk edit {bulk === 1 ? "is" : "are"}
          {" "}left out here.
        </p>
      )}
    </BlockRefProvider>
  );
}

function Cluster({ cluster }: { cluster: WorkCluster }) {
  return (
    <section className="current-work-section" aria-label={cluster.title}>
      <div className="work-cluster-head">
        <h2>{cluster.title}</h2>
        <span className="work-count">{count(cluster.pages.length)}</span>
      </div>
      <Pages pages={cluster.pages} />
      {cluster.lines.length > 0 && (
        <ul className="work-lines" aria-label="From daily notes">
          {cluster.lines.map((line) => (
            <li key={line.uid}>
              <span className="work-line-day">
                <PageLink title={line.page_title} tag={false} uid={line.uid} />
              </span>
              <InlineSegments segments={tokenizeBlock(line.text)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Pages({ pages }: { pages: CurrentWorkPage[] }) {
  return (
    <ul className="work-pages">
      {pages.map((page) => (
        <li key={page.id}><PageLink title={page.title} tag={false} plain /></li>
      ))}
    </ul>
  );
}
