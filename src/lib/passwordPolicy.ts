export interface PasswordCheckItem {
  id: 'length' | 'upper' | 'lower' | 'number' | 'special' | 'no_space';
  label: string;
  passed: boolean;
}

export interface PasswordValidationResult {
  valid: boolean;
  score: number; // 0 to 100
  label: 'Empty' | 'Very Weak' | 'Weak' | 'Moderate' | 'Strong' | 'Very Strong';
  checks: PasswordCheckItem[];
  error?: string;
}

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  'qwerty123',
  'admin123',
  'welcome1',
  'letmein1',
  'vidziko1',
  'Pass123!',
  'P@ssw0rd',
  'Password1!',
]);

/**
 * Enforces a harsh password policy:
 * - Minimum 8 characters (up to 128)
 * - At least 1 uppercase letter (A-Z)
 * - At least 1 lowercase letter (a-z)
 * - At least 1 numeric digit (0-9)
 * - At least 1 special character (!@#$%^&* etc.)
 * - No spaces or common leaked dictionary patterns
 */
export function validateHarshPassword(password: string): PasswordValidationResult {
  const pwd = typeof password === 'string' ? password : '';

  const checks: PasswordCheckItem[] = [
    {
      id: 'length',
      label: 'At least 8 characters',
      passed: pwd.length >= 8 && pwd.length <= 128,
    },
    {
      id: 'upper',
      label: 'At least 1 uppercase letter (A–Z)',
      passed: /[A-Z]/.test(pwd),
    },
    {
      id: 'lower',
      label: 'At least 1 lowercase letter (a–z)',
      passed: /[a-z]/.test(pwd),
    },
    {
      id: 'number',
      label: 'At least 1 number (0–9)',
      passed: /[0-9]/.test(pwd),
    },
    {
      id: 'special',
      label: 'At least 1 special character (!@#$%^&*...)',
      passed: /[^A-Za-z0-9\s]/.test(pwd),
    },
    {
      id: 'no_space',
      label: 'No spaces or whitespace',
      passed: pwd.length > 0 && !/\s/.test(pwd),
    },
  ];

  if (!pwd) {
    return {
      valid: false,
      score: 0,
      label: 'Empty',
      checks,
      error: 'Please enter a strong password containing letters, numbers, and special characters.',
    };
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const isCommonWeak = COMMON_WEAK_PASSWORDS.has(pwd) || COMMON_WEAK_PASSWORDS.has(pwd.toLowerCase());
  const allChecksPassed = passedCount === checks.length;
  const valid = allChecksPassed && !isCommonWeak;

  let score = Math.round((passedCount / checks.length) * 85);
  if (pwd.length >= 12 && allChecksPassed) score = 100;
  else if (pwd.length >= 10 && allChecksPassed) score = 92;
  if (isCommonWeak) score = Math.min(score, 25);

  let label: PasswordValidationResult['label'] = 'Very Weak';
  if (score >= 95) label = 'Very Strong';
  else if (score >= 80) label = 'Strong';
  else if (score >= 55) label = 'Moderate';
  else if (score >= 30) label = 'Weak';

  let error: string | undefined;
  if (!valid) {
    if (isCommonWeak) {
      error = 'This password is too common and easy to guess. Choose a unique combination of letters, numbers, and special characters.';
    } else {
      const missing = checks.filter((c) => !c.passed).map((c) => c.label.toLowerCase());
      error = `Password does not meet security requirements: must include ${missing.join(', ')}.`;
    }
  }

  return {
    valid,
    score,
    label,
    checks,
    error,
  };
}
