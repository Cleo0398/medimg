import { Fragment } from 'react';
import { fileNameParts } from './fileValidation';

/**
 * The case code under a step. A line may break right after a hyphen and nowhere else, so a code
 * is never split inside a run of letters or digits.
 */
export function StepCaseCode({ code }: { code: string }) {
  const parts = code.split(/(?<=-)/);
  return (
    <span className="upload-steps__code" title={code}>
      <span className="upload-steps__code-text">
        {parts.map((part, i) => (
          <Fragment key={i}>
            {part}
            {part.endsWith('-') && <wbr />}
          </Fragment>
        ))}
      </span>
    </span>
  );
}

/** The file name under a step: the stem gives way first and the suffix stays. */
export function StepFileName({ name }: { name: string }) {
  const { stem, suffix } = fileNameParts(name);
  return (
    <span className="upload-steps__file" title={name}>
      <span className="upload-steps__stem">{stem}</span>
      <span className="upload-steps__suffix">{suffix}</span>
    </span>
  );
}

/** The folder name under a step: whole, since a dot in it does not start a suffix. */
export function StepFolderName({ name }: { name: string }) {
  return (
    <span className="upload-steps__file" title={name}>
      <span className="upload-steps__stem">{name}</span>
      <span className="upload-steps__suffix"></span>
    </span>
  );
}
