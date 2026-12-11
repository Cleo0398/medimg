import { Fragment } from 'react';
import { Typography } from 'antd';

/**
 * A case code in bold. Browsers break a long word after "-" but not after "_",
 * so each of them is followed by a `<wbr>`: the code can wrap there and nowhere
 * else, and the text, and so the accessible name, stays the plain code.
 */
export function CaseCode({ code }: { code: string }) {
  const parts = code.split(/(?<=[-_])/);
  return (
    <Typography.Text strong>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </Typography.Text>
  );
}
