import {
  ArrowRightOutlined,
  BorderOutlined,
  ColumnWidthOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  StarOutlined,
} from '@ant-design/icons';
import { Button, Input, Modal, Tooltip } from 'antd';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { DrawTool } from './AnnotationLayer2D';
import { ANNOTATION_2D_KINDS, ARROW_TEXT_MAX } from './geometry2d';

const TOOL_ICONS: Record<DrawTool, ReactNode> = {
  RECTANGLE: <BorderOutlined />,
  POLYGON: <StarOutlined />,
  ARROW: <ArrowRightOutlined />,
  LENGTH: <ColumnWidthOutlined />,
};

/** The drawing tools, as toggle buttons. They are disabled while annotations are hidden. */
export function AnnotationTools({
  tool,
  onTool,
  visible,
}: {
  tool: DrawTool | null;
  onTool: (tool: DrawTool | null) => void;
  visible: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {ANNOTATION_2D_KINDS.map((kind) => (
        <Tooltip key={kind} title={t(`annotations.toolHints.${kind}`)}>
          <Button
            icon={TOOL_ICONS[kind]}
            type={tool === kind ? 'primary' : 'default'}
            aria-pressed={tool === kind}
            aria-label={t(`annotations.draw.${kind}`)}
            disabled={!visible}
            onClick={() => onTool(tool === kind ? null : kind)}
          />
        </Tooltip>
      ))}
    </>
  );
}

/** The show / hide switch of the annotations, as a toggle button. */
export function AnnotationVisibilityToggle({
  visible,
  onToggle,
}: {
  visible: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip title={t(visible ? 'annotations.hide' : 'annotations.show')}>
      <Button
        icon={visible ? <EyeOutlined /> : <EyeInvisibleOutlined />}
        aria-pressed={visible}
        aria-label={t('annotations.toggleVisible')}
        onClick={onToggle}
      />
    </Tooltip>
  );
}

/** Asks for the text of an arrow just drawn (empty is allowed). */
export function ArrowTextDialog({
  onSubmit,
  onCancel,
}: {
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  return (
    <Modal
      open
      title={t('annotations.arrowTextTitle')}
      okText={t('annotations.save')}
      cancelText={t('common.cancel')}
      onOk={() => onSubmit(text.trim())}
      onCancel={onCancel}
      destroyOnHidden
    >
      <label className="field-label" htmlFor="arrow-text">
        {t('annotations.arrowText')}
      </label>
      <Input
        id="arrow-text"
        value={text}
        maxLength={ARROW_TEXT_MAX}
        showCount
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onPressEnter={() => onSubmit(text.trim())}
      />
    </Modal>
  );
}
