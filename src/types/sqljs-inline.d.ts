declare module 'sql.js/dist/sql-wasm-inline.js' {
  const initSqlJs: (config?: Record<string, any>) => Promise<any>;
  export default initSqlJs;
}
