/// Pure adaptive-layout decision logic for the iPhone Duo (and any flexible
/// window). No Flutter or dart:* imports — unit-testable with plain asserts.
library workspace_layout;

/// Four poses from the OpenDesign iPhone Duo study.
enum WorkspaceMode { closed, flat, book, tabletop }

/// Inputs describing the current window.
class WorkspaceGeometry {
  /// Window width in CSS pixels.
  final double width;

  /// Window height in CSS pixels.
  final double height;

  /// True when the device is folded (small standalone surface).
  final bool folded;

  /// True when both halves are visible side by side (book).
  final bool bookish;

  /// True when the device is laid flat, showing the crease horizontally.
  final bool laying;

  /// True when a slide/preview surface is visible.
  final bool hasPreview;

  /// True when the composer / text input is active (keyboard-ish).
  final bool inputActive;

  const WorkspaceGeometry({
    required this.width,
    required this.height,
    this.folded = false,
    this.bookish = false,
    this.laying = false,
    this.hasPreview = true,
    this.inputActive = false,
  });
}

/// Result of the layout decision.
class WorkspaceLayout {
  final WorkspaceMode mode;

  /// Whether the sliding thumbnail row on the trailing side should be shown.
  /// Tabletop with tight vertical space hides it first (per the plan).
  final bool showThumbnailRow;

  /// True when the single-pane focused editor should win (too little room
  /// for two usable panes, or keyboard pushing a pane out of reach).
  final bool singlePane;

  /// One-line rationale for logs/tests.
  final String reason;

  const WorkspaceLayout({
    required this.mode,
    required this.showThumbnailRow,
    required this.singlePane,
    required this.reason,
  });
}

/// Decides the layout from window geometry. Pure and deterministic.
///
/// Rule of thumb, deliberately conservative:
/// - folded or very narrow -> Closed, single pane unless there is room.
/// - laying flat with a tall canvas -> Tabletop (preview above the bend).
/// - bookish wider surface -> Book (chat/files left, slide right).
/// - otherwise Flat (narrow leading column + larger canvas).
/// - very small height with input active -> single pane, thumbnail row hidden.
WorkspaceLayout decideWorkspaceLayout(WorkspaceGeometry g) {
  // Closed: folded, or too narrow to host two usable panes side by side.
  if (g.folded || g.width < 480) {
    final single = g.inputActive && g.height < 620;
    return WorkspaceLayout(
      mode: WorkspaceMode.closed,
      showThumbnailRow: !single,
      singlePane: single,
      reason: single ? 'narrow + input' : 'narrow surface',
    );
  }

  // Tabletop: laid flat, wide canvas, preview present, not so short that
  // the lower area is unusable.
  if (g.laying && g.width >= 760) {
    final tight = g.height < 520 || g.inputActive;
    return WorkspaceLayout(
      mode: WorkspaceMode.tabletop,
      showThumbnailRow: !tight,
      singlePane: tight,
      reason: tight ? 'tabletop tight' : 'tabletop',
    );
  }

  // Book: bookish side-by-side surface with room for both halves.
  if (g.bookish && g.width >= 700 && g.height >= 480) {
    return WorkspaceLayout(
      mode: WorkspaceMode.book,
      showThumbnailRow: g.height >= 620 && !g.inputActive,
      singlePane: false,
      reason: 'book surface',
    );
  }

  // Flat: the default split for wide-but-not-display-class windows.
  final single = g.width < 640 && g.inputActive;
  return WorkspaceLayout(
    mode: WorkspaceMode.flat,
    showThumbnailRow: g.height >= 460,
    singlePane: single,
    reason: single ? 'flat + input' : 'flat',
  );
}
