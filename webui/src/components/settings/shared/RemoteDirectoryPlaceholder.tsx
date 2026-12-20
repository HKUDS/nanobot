/** Shared by document startup and the first directory request. No saved hosts are assumed. */
export function RemoteDirectoryPlaceholder() {
  return <div className="startup-directory">
    <div className="startup-directory-local"><i /><div><i /><i /></div></div>
    <div className="startup-directory-add"><i /></div>
  </div>;
}
