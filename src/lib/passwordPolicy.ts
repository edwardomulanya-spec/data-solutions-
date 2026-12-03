export interface PasswordCheckItem {
  id: 'length' | 'upper' | 'lower' | 'number' | 'special';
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

export interface BrokenPasswordStrength {
  tier: 0 | 1 | 2 | 3;
  label: string;
  segments: [string, string, string];
  textColor: string;
  valid: boolean;
}

/**
 * Enforces system-wide password policy:
 * - 8 characters and above (up to 128)
 * - Combination of uppercase letters (A-Z), lowercase letters (a-z), numbers (0-9), and special characters
 */
export function validateHarshPassword(password: string): PasswordValidationResult {
  const pwd = typeof password === 'string' ? password : '';

  const checks: PasswordCheckItem[] = [
    {
      id: 'length',
      label: '8 characters or more',
      passed: pwd.length >= 8 && pwd.length <= 128,
    },
    {
      id: 'upper',
      label: 'Uppercase letter (A–Z)',
      passed: /[A-Z]/.test(pwd),
    },
    {
      id: 'lower',
      label: 'Lowercase letter (a–z)',
      passed: /[a-z]/.test(pwd),
    },
    {
      id: 'number',
      label: 'Number (0–9)',
      passed: /[0-9]/.test(pwd),
    },
    {
      id: 'special',
      label: 'Special character (!@#$%^&*...)',
      passed: /[^A-Za-z0-9\s]/.test(pwd),
    },
  ];

  if (!pwd) {
    return {
      valid: false,
      score: 0,
      label: 'Empty',
      checks,
      error: 'Password must be at least 8 characters and combine uppercase letters, lowercase letters, numbers, and special characters.',
    };
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const valid = passedCount === checks.length;

  let score = Math.round((passedCount / checks.length) * 85);
  if (pwd.length >= 12 && valid) score = 100;
  else if (pwd.length >= 10 && valid) score = 92;

  let label: PasswordValidationResult['label'] = 'Very Weak';
  if (score >= 95) label = 'Very Strong';
  else if (score >= 80) label = 'Strong';
  else if (score >= 55) label = 'Moderate';
  else if (score >= 30) label = 'Weak';

  let error: string | undefined;
  if (!valid) {
    const missing = checks.filter((c) => !c.passed).map((c) => c.label.toLowerCase());
    error = `Password must include ${missing.join(', ')}.`;
  }

  return {
    valid,
    score,
    label,
    checks,
    error,
  };
}

/**
 * Computes the 3-piece broken progress bar state:
 * - Weak (tier 1): 1st portion Red (#ef4444)
 * - Fair (tier 2): 2 portions Orange (#f97316) when numbers + mixed capital & small letters are present
 * - Strong (tier 3): 3 portions Green (#16a34a) when small letters, capital letters, numbers, special characters & 8+ characters are met
 */
export function getBrokenPasswordStrength(password: string): BrokenPasswordStrength {
  const pwd = typeof password === 'string' ? password : '';
  const neutral = '#e2e8f0';

  if (!pwd) {
    return {
      tier: 0,
      label: '',
      segments: [neutral, neutral, neutral],
      textColor: '#64748b',
      valid: false,
    };
  }

  const hasLower = /[a-z]/.test(pwd);
  const hasUpper = /[A-Z]/.test(pwd);
  const hasNumber = /[0-9]/.test(pwd);
  const hasSpecial = /[^A-Za-z0-9\s]/.test(pwd);
  const hasMinLength = pwd.length >= 8 && pwd.length <= 128;

  const hasMixedLettersAndNumbers = hasLower && hasUpper && hasNumber;
  const isStrongValid = hasMixedLettersAndNumbers && hasSpecial && hasMinLength;

  if (isStrongValid) {
    return {
      tier: 3,
      label: 'Strong password',
      segments: ['#16a34a', '#16a34a', '#16a34a'],
      textColor: '#16a34a',
      valid: true,
    };
  }

  if (hasMixedLettersAndNumbers) {
    return {
      tier: 2,
      label: hasSpecial && !hasMinLength ? 'Fair password (need 8+ characters)' : 'Fair password',
      segments: ['#f97316', '#f97316', neutral],
      textColor: '#ea580c',
      valid: false,
    };
  }

  return {
    tier: 1,
    label: 'Weak password',
    segments: ['#ef4444', neutral, neutral],
    textColor: '#dc2626',
    valid: false,
  };
}
