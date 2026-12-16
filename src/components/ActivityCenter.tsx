import React from "react";
import { Icon } from "./Icon";

export type ActivityCenterItem = {
  id: string;
  title: string;
  summary: string;
  tone: "info" | "warning" | "error";
  running?: boolean;
  details?: string[];
  actionLabel?: string;
  onAction?: () => void | Promise<void>;
  actionDisabled?: boolean;
  onDismiss?: () => void;
};

type Props = {
  items: ActivityCenterItem[];
  onClose: () => void;
  onActionError?: (item: ActivityCenterItem, err: unknown) => void;
};

export const ActivityCenter = React.memo(function ActivityCenter({
  items,
  onClose,
  onActionError,
}: Props) {
  const panel = React.useRef<HTMLDivElement>(null);
  const runningCount = items.filter((item) => item.running).length;
  React.useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) onClose();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [onClose]);

  const runAction = React.useCallback(
    (item: ActivityCenterItem) => {
      if (!item.onAction) return;
      try {
        const result = item.onAction();
        if (result) {
          void Promise.resolve(result).catch((err) => onActionError?.(item, err));
        }
      } catch (err) {
        onActionError?.(item, err);
      }
    },
    [onActionError],
  );

  return (
    <div ref={panel} className="sidebarActionMenuDropdown activityCenterDropdown" role="dialog" aria-label="Activity center">
      <div className="activityCenterHeader">
        <div className="topbarSettingsLabel">Activity</div>
        {runningCount > 0 ? (
          <div className="activityCenterRunningLabel">
            <span className="activityCenterRunningDot" aria-hidden="true" />
            <span>{runningCount} running</span>
          </div>
        ) : null}
        <button type="button" className="activityCenterItemClose" aria-label="Close Activity Center" onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </div>

      {items.length === 0 ? (
        <div className="activityCenterEmpty">No current activity.</div>
      ) : (
        <div className="activityCenterList">
          {items.map((item) => (
            <div
              key={item.id}
              className={`activityCenterItem activityCenterItem-${item.tone} ${
                item.running ? "activityCenterItemRunning" : ""
              }`}
            >
              <div className="activityCenterItemHeader">
                <div className="activityCenterItemTitleRow">
                  <span className="activityCenterItemDot" aria-hidden="true" />
                  <span className="activityCenterItemTitle">{item.title}</span>
                </div>
                {item.onDismiss ? (
                  <button
                    type="button"
                    className="activityCenterItemClose"
                    onClick={item.onDismiss}
                    title="Dismiss"
                    aria-label="Dismiss"
                  >
                    <Icon name="close" size={12} />
                  </button>
                ) : null}
              </div>

              <div className="activityCenterItemSummary" title={item.summary}>
                {item.summary}
              </div>

              {item.details && item.details.length > 0 ? (
                <div className="activityCenterItemDetails">
                  {item.details.map((detail, index) => (
                    <div key={`${item.id}-${index}`} className="activityCenterItemDetail" title={detail}>
                      {detail}
                    </div>
                  ))}
                </div>
              ) : null}

              {item.actionLabel && item.onAction ? (
                <div className="activityCenterItemActions">
                  <button
                    type="button"
                    className="btnSmall"
                    onClick={() => runAction(item)}
                    disabled={item.actionDisabled}
                  >
                    {item.actionLabel}
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});
