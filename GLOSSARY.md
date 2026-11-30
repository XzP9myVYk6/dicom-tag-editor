# DICOM Tag Editor

A browser-local environment for inspecting, editing, comparing, de-identifying, and previewing DICOM medical imaging files without uploading data to a server. This glossary defines the canonical domain language shared across parsing, editing, visualization, and conformance checking.

## Language

### Workspace & Documents

**Workspace**:
The collection of open **Document Session** entries managed together in a single browser session, supporting multi-file navigation, batch editing, and side-by-side comparison.
_Avoid_: Project, window, file list

**Document Session**:
An open file entry inside the **Workspace** that pairs a parsed **DICOM Document** with its independent undo/redo history, selection state, and save target.
_Avoid_: Tab, file item, buffer

**DICOM Document**:
An in-memory representation of a single DICOM Part 10 or raw binary file, composed of its **File Meta**, main **Dataset**, **Transfer Syntax**, and byte-preserving edit state.
_Avoid_: Dicom file, parsed object, record

**Save Baseline**:
The last confirmed saved state of a **DICOM Document**, against which modified, added, and **Pending Delete** changes are measured without discarding undo/redo history.
_Avoid_: Checkpoint, snapshot, clean state

### DICOM Structure & Elements

**File Meta**:
The Group `0002` header section of a Part 10 **DICOM Document** that carries storage identity and **Transfer Syntax** metadata encoded in Explicit VR Little Endian.
_Avoid_: Preamble, file header, meta header

**Dataset**:
The ordered body of standard and private attributes following the **File Meta** in a **DICOM Document**, organized hierarchically when **Sequence (SQ)** elements are present.
_Avoid_: Payload, body, tag list

**Transfer Syntax**:
The DICOM UID specifying byte order, explicit or implicit **Value Representation (VR)** encoding, and pixel compression for a **DICOM Document**.
_Avoid_: Encoding format, codec, syntax mode

**Tag Node**:
A single DICOM attribute entry within the **File Meta**, main **Dataset**, or a **Sequence (SQ)** item, holding its `(GGGG,EEEE)` tag, **Value Representation (VR)**, value, and edit status.
_Avoid_: Row, field, element item

**Value Representation (VR)**:
The two-letter DICOM data type (such as `PN`, `DA`, `UI`, `SQ`, or `OB`) that governs a **Tag Node**'s syntax, length limits, padding byte, and validation rules.
_Avoid_: Data type, field type, format code

**Sequence (SQ)**:
A hierarchical **Tag Node** whose value is an ordered list of nested items, each containing its own child **Tag Node** entries.
_Avoid_: Folder, group, nested array

**Private Tag**:
An odd-numbered group **Tag Node** reserved for vendor-specific metadata, scoped by a Private Creator block identifier.
_Avoid_: Custom tag, unknown tag, vendor field

**Read-Only Tag**:
A **Tag Node** whose value is derived from structural encoding or synchronized automatically on save—such as File Meta Group Length, **Transfer Syntax**, delimiter tags, or synced Media Storage UIDs—and therefore cannot be edited directly.
_Avoid_: Locked tag, immutable field, system tag

**Pending Delete**:
An edit state on a **Tag Node** marking it for omission on the next save while keeping it visible and restorable until the **Save Baseline** advances.
_Avoid_: Soft delete, hidden tag, tombstoned tag

### Clinical Content & Rendering

**Structured Report (SR)**:
A **DICOM Document** whose **Dataset** encodes a hierarchical clinical document tree inside Content Sequence (`(0040,A730)`), composed of typed nodes such as `CONTAINER`, `TEXT`, `CODE`, and `NUM`.
_Avoid_: Report view, clinical note, text dump

**Pixel Viewport**:
The interactive image inspection state for a **DICOM Document**, pairing decoded multi-frame pixel data with **Window/Level**, polarity inversion, zoom, pan, cursor readout, and **Overlay Plane** visibility.
_Avoid_: Canvas panel, image viewer, preview widget

**Window/Level**:
The pair of grayscale contrast parameters—Window Width and Window Center—used to map modality pixel intensities (such as Hounsfield Units) onto display luminance inside a **Pixel Viewport**.
_Avoid_: Brightness/contrast, LUT preset, exposure

**Overlay Plane**:
A 1-bit graphic or annotation layer stored in an even `60xx` group or embedded in unused pixel bits, composited over rendered image frames in a **Pixel Viewport**.
_Avoid_: Mask layer, annotation bitmap, graphic channel

### Privacy & Conformance

**De-identification**:
The recursive transformation of a **DICOM Document** to replace, clear, or remove identifying attributes, remap instance UIDs consistently, and strip identifying **File Meta** according to a **PHI Profile**.
_Avoid_: Scrubbing, masking, full HIPAA anonymization

**PHI Profile**:
A named partial de-identification preset (`Basic`, `Extended`, or `Teaching`) based on DICOM PS3.15 Annex E that defines which identifying **Tag Node** entries are replaced, removed, date-shifted, or retained.
_Avoid_: Anonymizer mode, privacy preset, compliance profile

**QA Check**:
A deterministic conformance inspection of a **DICOM Document** that reports **Value Representation (VR)** errors, **File Meta**–**Dataset** UID mismatches, character set encoding issues, pixel geometry defects, and remaining PHI counts.
_Avoid_: Linter, validator, health check
