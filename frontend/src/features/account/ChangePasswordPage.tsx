import { CheckOutlined, LockOutlined } from '@ant-design/icons';
import { useMutation } from '@tanstack/react-query';
import { Alert, App, Button, Card, Form, Input, Typography } from 'antd';
import type { Rule } from 'antd/es/form';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { accountApi } from '@/api/endpoints';
import { refreshAccessToken, SessionExpiredError } from '@/api/http';
import { hasProblemType, isTooManyAttempts, retryAfterMinutes, toAppError } from '@/api/problem';
import { selectPasswordChangeRequired, useAuthStore } from '@/features/auth/authStore';
import { returnTarget } from '@/features/auth/redirects';
import { sameUserSignal } from '@/features/auth/sameUser';
import { ProblemAlert } from '@/shared/components/ProblemAlert';
import { serverFieldErrors } from '@/shared/lib/formErrors';
import { passwordViolations, violationsFromServer, type PasswordViolation } from './passwordPolicy';

interface PasswordForm {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

const FIELDS = ['currentPassword', 'newPassword'] as const;

/** Problem types of a refused `POST /me/password` (both 422; a 401 would end the session). */
const WRONG_CURRENT_PASSWORD = 'wrong-current-password';
const PASSWORD_POLICY = 'password-policy';

type FieldErrors = Array<{ name: keyof PasswordForm; errors: string[] }>;

/**
 * `/account/password`. Reached from the account menu, or forced: while the user must replace a
 * temporary password every route redirects here (see `RequireAuth`) and the page offers nothing
 * else. After the change the session is renewed, so a new access token is used from then on; if
 * the server ended the session instead, the user signs in again with the new password.
 */
export default function ChangePasswordPage() {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const [form] = Form.useForm<PasswordForm>();
  const forced = useAuthStore(selectPasswordChangeRequired);
  const username = useAuthStore((s) => s.user?.username);

  const change = useMutation({
    mutationFn: (values: PasswordForm) =>
      accountApi.changePassword({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      }),
  });

  /**
   * Where a refusal belongs: the server's field errors on their field, a wrong current password on
   * that field, the broken policy rules (`violations`) on the new password. Nothing (empty) for
   * anything else, which is shown above the form.
   */
  const fieldErrorsOf = (error: unknown): FieldErrors => {
    const fields = serverFieldErrors(error, FIELDS, t('errors.field'));
    if (fields.length > 0) return fields;
    if (hasProblemType(error, WRONG_CURRENT_PASSWORD)) {
      return [{ name: 'currentPassword', errors: [t('account.wrongCurrent')] }];
    }
    if (hasProblemType(error, PASSWORD_POLICY)) {
      const broken = violationsFromServer(toAppError(error).properties.violations);
      if (broken.length > 0) {
        return [{ name: 'newPassword', errors: broken.map((v) => t(`account.errors.${v}`)) }];
      }
    }
    return [];
  };

  /** The 429 text comes from i18n, never from the server's English `detail`. */
  const throttleText = (error: unknown): string => {
    const minutes = retryAfterMinutes(error);
    return minutes === null
      ? t('account.tooManyAttemptsNoTime')
      : t('account.tooManyAttempts', { minutes });
  };

  const onFinish = (values: PasswordForm) => {
    const wasForced = forced;
    // The follow-ups below belong to the user who changed the password: once another user holds
    // the tab they do not touch its session, its messages or its page. A renewal that fails
    // after another user took the tab still comes back here, and is read as "offline".
    const { signal, release } = sameUserSignal();
    const afterChange = async () => {
      if (signal.aborted) return;
      try {
        // A new access token, so nothing still carries the old "change required" state.
        await refreshAccessToken();
      } catch (error) {
        if (error instanceof SessionExpiredError) {
          // The server ended this session too: the login page says why.
          const result = useAuthStore.getState().signOutAfterPasswordChange(error.session);
          // The same user signed in again meanwhile: that session goes on like a renewed one.
          if (result !== 'taken-up') return;
        }
        // Offline for a moment: the session stays, the next request refreshes as usual.
      }
      if (signal.aborted) return;
      useAuthStore.getState().passwordChanged();
      form.resetFields();
      void message.success(t('account.changed'));
      if (wasForced)
        void navigate(returnTarget(location.state, useAuthStore.getState().user?.id ?? null), {
          replace: true,
        });
    };
    // The promise, not the call's callbacks: those do not run once the page has gone, and the
    // watch on the user must be released then too.
    void change
      .mutateAsync(values)
      .then(afterChange, (error: unknown) => {
        const fields = fieldErrorsOf(error);
        if (fields.length > 0) form.setFields(fields);
      })
      .finally(release);
  };

  const policyRule = (violation: PasswordViolation, text: string): Rule => ({
    validator: (_rule, value: unknown) => {
      if (typeof value !== 'string' || value === '') return Promise.resolve();
      const current = form.getFieldValue('currentPassword') as string | undefined;
      return passwordViolations(value, { currentPassword: current, username }).includes(violation)
        ? Promise.reject(new Error(text))
        : Promise.resolve();
    },
  });

  // A field shows its own text; the server's sentences, and anything else (5xx, network, other
  // 422), are above the form.
  const ownTexts =
    change.isError &&
    serverFieldErrors(change.error, FIELDS, '').length === 0 &&
    fieldErrorsOf(change.error).length > 0;
  const generalError = change.isError && !ownTexts;

  return (
    <div className="page page--narrow">
      <Card className="password-card">
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          <LockOutlined aria-hidden /> {forced ? t('account.forcedTitle') : t('account.title')}
        </Typography.Title>
        {forced && (
          <Alert
            type="warning"
            showIcon
            title={t('account.forcedBody')}
            style={{ marginBottom: 16 }}
          />
        )}
        {generalError &&
          (isTooManyAttempts(change.error) ? (
            <Alert
              type="error"
              showIcon
              title={throttleText(change.error)}
              style={{ marginBottom: 16 }}
            />
          ) : (
            <ProblemAlert error={change.error} style={{ marginBottom: 16 }} />
          ))}

        <div className="password-policy" id="password-policy">
          <Typography.Text strong>{t('account.policyTitle')}</Typography.Text>
          <ul>
            {(['length', 'maxBytes', 'letterDigit', 'differs', 'username'] as const).map((rule) => (
              <li key={rule}>
                <CheckOutlined aria-hidden /> {t(`account.policy.${rule}`)}
              </li>
            ))}
          </ul>
        </div>

        <Form<PasswordForm>
          form={form}
          layout="vertical"
          requiredMark={false}
          onFinish={onFinish}
          disabled={change.isPending}
        >
          {/* Lets password managers attach the new password to the right account. */}
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={username ?? ''}
            readOnly
            hidden
          />
          <Form.Item
            name="currentPassword"
            label={t('account.current')}
            rules={[{ required: true, message: t('account.currentRequired') }]}
          >
            <Input.Password autoComplete="current-password" autoFocus />
          </Form.Item>
          <Form.Item
            name="newPassword"
            label={t('account.newPassword')}
            dependencies={['currentPassword']}
            rules={[
              { required: true, message: t('account.newRequired') },
              policyRule('length', t('account.errors.length')),
              policyRule('tooLong', t('account.errors.tooLong')),
              policyRule('letter', t('account.errors.letter')),
              policyRule('digit', t('account.errors.digit')),
              policyRule('same', t('account.errors.same')),
              policyRule('username', t('account.errors.username')),
            ]}
          >
            <Input.Password autoComplete="new-password" aria-describedby="password-policy" />
          </Form.Item>
          <Form.Item
            name="confirmPassword"
            label={t('account.confirm')}
            dependencies={['newPassword']}
            rules={[
              { required: true, message: t('account.confirmRequired') },
              ({ getFieldValue }) => ({
                validator: (_rule, value: unknown) =>
                  !value || value === getFieldValue('newPassword')
                    ? Promise.resolve()
                    : Promise.reject(new Error(t('account.mismatch'))),
              }),
            ]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={change.isPending}>
            {t('account.submit')}
          </Button>
        </Form>
      </Card>
    </div>
  );
}
