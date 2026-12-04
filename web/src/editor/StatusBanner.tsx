import { Ban, CloudOff, RefreshCw, TriangleAlert, Wrench } from 'lucide-react';
import { useT } from '../i18n';
import type { RoomView } from '../page/page-state';

// The line above the page body when the room needs saying something (spec §14): the socket is
// reconnecting (edits wait locally and merge when it is back), the D1 copy stopped because the
// page is too large, or the access ended (close 4403; final, no reconnecting). A room that needs a
// newer editor (close 4426, P6-R77) says the tab reloads (editor/update-reload.ts), with a Reload
// button for when it does not (it reloaded less than a minute ago).
// During the owner's maintenance (close 1013, P8-R105) it says so in place of reconnecting.

export function StatusBanner({ room }: { room: RoomView }) {
  const m = useT();
  if (room.ended === 'update') {
    return (
      <div className="editor-banner" role="alert" data-testid="room-update">
        <RefreshCw size={16} aria-hidden />
        <span>{m.editor.update}</span>
        <button type="button" className="lock-button" data-testid="room-update-reload" onClick={() => location.reload()}>
          {m.editor.reload}
        </button>
      </div>
    );
  }
  if (room.ended) {
    return (
      <div className="editor-banner" role="alert" data-testid="room-ended">
        <Ban size={16} aria-hidden />
        <span>{room.ended === 'deleted' ? m.editor.deleted : m.editor.noAccess}</span>
      </div>
    );
  }
  return (
    <>
      {room.maintenance ? (
        <div className="editor-banner" role="status" data-testid="room-maintenance">
          <Wrench size={16} aria-hidden />
          <span>{m.editor.maintenance}</span>
        </div>
      ) : room.status === 'reconnecting' && (
        <div className="editor-banner" role="status" data-testid="room-reconnecting">
          <CloudOff size={16} aria-hidden />
          <span>{m.editor.reconnecting}</span>
        </div>
      )}
      {room.droppedOffline && (
        <div className="editor-banner" role="status" data-testid="room-offline-dropped">
          <TriangleAlert size={16} aria-hidden />
          <span>{m.editor.offlineDropped}</span>
        </div>
      )}
      {room.tooLarge && (
        <div className="editor-banner" role="status" data-testid="room-too-large">
          <TriangleAlert size={16} aria-hidden />
          <span>{m.editor.tooLarge}</span>
        </div>
      )}
    </>
  );
}
