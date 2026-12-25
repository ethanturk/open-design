import 'package:flutter_test/flutter_test.dart';

import '../lib/app/adaptive/workspace_layout.dart';

void main() {
  test('narrow + folded -> Closed', () {
    final layout = decideWorkspaceLayout(const WorkspaceGeometry(width: 380, height: 760, folded: true));
    expect(layout.mode, WorkspaceMode.closed);
  });

  test('wide flat + input -> Tabletop, tight, single pane', () {
    final layout = decideWorkspaceLayout(const WorkspaceGeometry(width: 1000, height: 480, laying: true, inputActive: true));
    expect(layout.mode, WorkspaceMode.tabletop);
    expect(layout.showThumbnailRow, isFalse);
    expect(layout.singlePane, isTrue);
  });

  test('bookish -> Book, roomy shows thumbnail row', () {
    final layout = decideWorkspaceLayout(const WorkspaceGeometry(width: 820, height: 700, bookish: true));
    expect(layout.mode, WorkspaceMode.book);
    expect(layout.showThumbnailRow, isTrue);
  });

  test('default -> Flat, split without input', () {
    final layout = decideWorkspaceLayout(const WorkspaceGeometry(width: 620, height: 700));
    expect(layout.mode, WorkspaceMode.flat);
    expect(layout.singlePane, isFalse);
  });

  test('narrow + input -> Closed, single pane, no thumbnails', () {
    final layout = decideWorkspaceLayout(const WorkspaceGeometry(width: 420, height: 560, inputActive: true));
    expect(layout.mode, WorkspaceMode.closed);
    expect(layout.singlePane, isTrue);
    expect(layout.showThumbnailRow, isFalse);
  });
}
