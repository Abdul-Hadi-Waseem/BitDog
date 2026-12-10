import { AllCommunityModule, ModuleRegistry, themeQuartz } from 'ag-grid-community';

ModuleRegistry.registerModules([AllCommunityModule]);

export const GRID_THEME = themeQuartz.withParams({
  backgroundColor: 'var(--app)', foregroundColor: 'var(--text)', headerBackgroundColor: 'var(--bar)', headerTextColor: 'var(--muted)', borderColor: 'var(--line)', accentColor: 'var(--accent)',
  selectedRowBackgroundColor: 'var(--select)', fontFamily: 'inherit', fontSize: 12, headerFontWeight: 500, rowHeight: 22, headerHeight: 26, cellHorizontalPadding: 8, wrapperBorder: false, wrapperBorderRadius: 0,
});
