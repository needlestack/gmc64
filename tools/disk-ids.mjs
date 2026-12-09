// tools/disk-ids.mjs
//
// Id for a program on a disk, shared by the tools that name posters and manifest
// entries: "<disk id>.<program>", where <program> is its file name before the slash,
// lowercased, runs of anything else turned into "-"; "untitled" for a blank name
// (Fabian's "      /PRG"). Programs on one disk never share a name, so it's unique per
// disk. The archive repo's tools/build_site_data.py makes the same ids: keep in step.
export function programEntryId(diskId, file) {
    const base = file.split('/')[0].trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return `${diskId}.${base || 'untitled'}`;
}
