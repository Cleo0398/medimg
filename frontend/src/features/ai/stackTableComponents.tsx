import type { ComponentProps } from 'react';

/**
 * Explicit table roles for the tables that turn into stacked blocks on narrow screens.
 * Some browsers drop the table semantics once the cells are no longer laid out as a table.
 * One object for every table: a new object on each render would remount the rows.
 */
export const stackTableComponents = {
  table: (props: ComponentProps<'table'>) => <table {...props} role="table" />,
  header: {
    wrapper: (props: ComponentProps<'thead'>) => <thead {...props} role="rowgroup" />,
    row: (props: ComponentProps<'tr'>) => <tr {...props} role="row" />,
    cell: (props: ComponentProps<'th'>) => <th {...props} role="columnheader" />,
  },
  body: {
    wrapper: (props: ComponentProps<'tbody'>) => <tbody {...props} role="rowgroup" />,
    row: (props: ComponentProps<'tr'>) => <tr {...props} role="row" />,
    cell: (props: ComponentProps<'td'>) => <td {...props} role="cell" />,
  },
};
