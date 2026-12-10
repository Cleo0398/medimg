import { BgColorsOutlined } from '@ant-design/icons';
import { Slider, Tooltip } from 'antd';
import { useId } from 'react';

/**
 * Opacity slider of an overlay. With `showLabel` the name is written next to it; otherwise only an
 * icon shows, and the name stays as a tooltip and as the slider's accessible name.
 */
export function OpacityControl({
  label,
  value,
  onChange,
  showLabel,
  width = 96,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  showLabel: boolean;
  width?: number;
}) {
  const labelId = useId();
  return (
    <div className="viewer-toolbar__opacity">
      {showLabel ? (
        <span id={labelId}>{label}</span>
      ) : (
        <Tooltip title={label}>
          <BgColorsOutlined className="viewer-toolbar__opacity-icon" aria-hidden />
        </Tooltip>
      )}
      <Slider
        min={0}
        max={1}
        step={0.05}
        value={value}
        onChange={onChange}
        style={{ width }}
        {...(showLabel ? { ariaLabelledByForHandle: labelId } : { ariaLabelForHandle: label })}
        tooltip={{ formatter: (v) => `${Math.round((v ?? 0) * 100)}%` }}
      />
    </div>
  );
}
