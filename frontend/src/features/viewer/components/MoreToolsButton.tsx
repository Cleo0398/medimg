import { EllipsisOutlined } from '@ant-design/icons';
import { Button, Dropdown, Tooltip, type MenuProps } from 'antd';
import { useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * The "More tools" menu of a toolbar that has no room for all its groups. Opens with Enter, Space or
 * a click, closes with Escape and gives focus back to the button.
 */
export function MoreToolsButton({
  items,
  buttonRef,
}: {
  items: NonNullable<MenuProps['items']>;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t('viewer.moreTools');
  return (
    <Dropdown
      menu={{ items, selectable: false, onClick: () => setOpen(false) }}
      trigger={['click']}
      placement="bottomRight"
      open={open}
      onOpenChange={setOpen}
    >
      <Tooltip title={label}>
        <Button
          ref={buttonRef}
          icon={<EllipsisOutlined />}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
        />
      </Tooltip>
    </Dropdown>
  );
}
