import { ArrowUpCircle, Info, X } from "lucide-react";

export function Toast({ message, updateReady, close, apply }: {
  message: string;
  updateReady: boolean;
  close: () => void;
  apply: () => void;
}) {
  const showUpdate = updateReady && !message;
  const label = message || (showUpdate ? "随身听有新版本" : "");
  const Icon = showUpdate ? ArrowUpCircle : Info;

  return (
    <div className={label ? "toast-bubble" : "toast-bubble toast-empty"}>
      {label && <Icon className="toast-icon" size={18} aria-hidden="true" />}
      <span className="toast-message" role="status">{label}</span>
      {showUpdate ? (
        <button className="toast-update" onClick={apply}>立即更新</button>
      ) : message && (
        <button className="toast-close" aria-label="关闭提示" onClick={close}>
          <X size={17} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
