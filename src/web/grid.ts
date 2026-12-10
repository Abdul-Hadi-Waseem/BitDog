import { AllCommunityModule, ModuleRegistry, themeQuartz } from 'ag-grid-community';

ModuleRegistry.registerModules([AllCommunityModule]);

export const GRID_THEME = themeQuartz.withParams({
  backgroundColor: 'var(--app)',
  foregroundColor: 'var(--text)',
  headerBackgroundColor: 'var(--bar)',
  headerTextColor: 'var(--muted)',
  headerCellHoverBackgroundColor: 'var(--row-hover)',
  borderColor: 'var(--line)',
  accentColor: 'var(--accent)',
  rangeSelectionBorderColor: 'var(--accent)',
  selectedRowBackgroundColor: 'var(--select)',
  rowHoverColor: 'var(--row-hover)',
  oddRowBackgroundColor: 'transparent',
  rowBorder: { color: 'var(--line)', width: 1, style: 'solid' },
  columnBorder: false,
  headerColumnBorder: false,
  headerColumnResizeHandleColor: 'var(--line-strong)',
  fontFamily: 'inherit',
  fontSize: 12,
  headerFontSize: 11,
  headerFontWeight: 600,
  rowHeight: 22,
  headerHeight: 26,
  cellHorizontalPadding: 8,
  iconSize: 12,
  wrapperBorder: false,
  wrapperBorderRadius: 0,
});
