// Settings rows for the live price feed.
import type { FeedInfo } from "../feed.ts";

const LABEL: Record<FeedInfo["state"], string> = {
  off: "Idle",
  connecting: "Connecting…",
  live: "Streaming",
  down: "Reconnecting…",
};

export function FeedRows(props: { feed: FeedInfo; enabled: boolean }) {
  const { feed, enabled } = props;
  const secs = feed.lastUpdate ? Math.max(0, Math.round((Date.now() - feed.lastUpdate) / 1000)) : null;
  return (
    <>
      <div class="src-row">
        <span>Live prices</span>
        <span class={`s ${!enabled ? "" : feed.state === "live" ? "green" : feed.state === "down" ? "red" : ""}`}>
          {!enabled ? "Off" : LABEL[feed.state]}
          {enabled && feed.error ? <div class="red">{feed.error}</div> : null}
        </span>
      </div>
      {enabled && (
        <div class="src-row">
          <span>Markets followed</span>
          <span class="s num">
            {feed.count}
            {secs !== null && feed.state === "live" ? ` · last tick ${secs}s ago` : ""}
          </span>
        </div>
      )}
      <p class="help">
        Prices for live games on your watchlist, and games you hold a position in, stream from Kalshi as they change (marked <span class="stream-dot inline" />).
        Everything else refreshes every few seconds.
        {enabled ? "" : " Needs trading enabled with production keys; LIVE_FEED in wrangler.jsonc turns it off."}
      </p>
    </>
  );
}
