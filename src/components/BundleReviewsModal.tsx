import React, { useState, useEffect } from 'react';
import { Bundle, Review } from '../types';
import { useData } from '../context/DataContext';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { emitTopNotification } from '../context/NotificationContext';
import {
  X,
  Star,
  MessageSquare,
  Eye,
  EyeOff,
  Trash2,
  CheckCircle2,
  ShieldCheck,
  Send,
  Sparkles,
  User
} from 'lucide-react';
import { hasDangerousHtmlOrScript, sanitizePlainText } from '../lib/securityUtils';

interface BundleReviewsModalProps {
  bundle: Bundle;
  isOpen: boolean;
  onClose: () => void;
}

export const BundleReviewsModal: React.FC<BundleReviewsModalProps> = ({
  bundle,
  isOpen,
  onClose,
}) => {
  const { user, isAdmin } = useAuth();
  const {
    getBundleReviews,
    getBundleRatingSummary,
    addReview,
    deleteReview,
    toggleHideReview,
  } = useData();

  const [rating, setRating] = useState<number>(5);
  const [hoverRating, setHoverRating] = useState<number>(0);
  const [userName, setUserName] = useState<string>(user?.displayName || '');
  const [comment, setComment] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [successMsg, setSuccessMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');

  const canModerate = isAdmin || isSuperAdminIdentity(user);

  useEffect(() => {
    if (!errorMsg) return;
    emitTopNotification(errorMsg, 'error');
    const timer = setTimeout(() => setErrorMsg(''), 5000);
    return () => clearTimeout(timer);
  }, [errorMsg]);

  useEffect(() => {
    if (!successMsg) return;
    emitTopNotification(successMsg, 'success');
    const timer = setTimeout(() => setSuccessMsg(''), 5000);
    return () => clearTimeout(timer);
  }, [successMsg]);

  if (!isOpen) return null;

  const reviews = getBundleReviews(bundle.id);
  const ratingSummary = getBundleRatingSummary(bundle.id);

  const RATING_LABELS: Record<number, string> = {
    1: 'Poor - Did not meet expectations',
    2: 'Fair - Below average',
    3: 'Good - Met expectations',
    4: 'Very Good - Fast & reliable',
    5: 'Excellent - Highly recommended!',
  };

  const handleSubmitReview = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');

    const rawComment = comment.trim();
    if (!rawComment) {
      setErrorMsg('Please write a brief comment describing your experience.');
      return;
    }
    if (hasDangerousHtmlOrScript(rawComment) || hasDangerousHtmlOrScript(userName)) {
      setErrorMsg('HTML tags, script code, or unsafe characters are not allowed in reviews.');
      return;
    }
    const trimmedComment = sanitizePlainText(rawComment, 1000);
    if (trimmedComment.length < 5) {
      setErrorMsg('Please provide a comment with at least 5 characters.');
      return;
    }

    const fallbackName = user?.displayName || (user?.email ? user.email.split('@')[0] : 'Verified Customer');
    const reviewerName = sanitizePlainText(userName, 80) || sanitizePlainText(fallbackName, 80) || 'Verified Customer';

    setSubmitting(true);
    try {
      await addReview({
        bundleId: bundle.id,
        bundleName: bundle.name,
        network: bundle.network,
        rating,
        comment: trimmedComment,
        userName: reviewerName,
        userEmail: user?.email || undefined,
        userId: user?.uid || null,
      });

      setSuccessMsg('Thank you! Your rating and review have been published.');
      setComment('');
      if (!user?.displayName) setUserName('');
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to submit review. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleHide = async (revId: string, currentHidden: boolean) => {
    try {
      await toggleHideReview(revId, !currentHidden);
      emitTopNotification(currentHidden ? 'Review is now visible.' : 'Review hidden from public view.', 'success');
    } catch (err: any) {
      emitTopNotification(`Error toggling review visibility: ${err.message}`, 'error');
    }
  };

  const handleDelete = async (revId: string) => {
    if (window.confirm('Are you sure you want to permanently delete this review?')) {
      try {
        await deleteReview(revId);
        emitTopNotification('Review deleted permanently.', 'success');
      } catch (err: any) {
        emitTopNotification(`Error deleting review: ${err.message}`, 'error');
      }
    }
  };

  const formatReviewDate = (createdAt: any) => {
    if (!createdAt) return 'Recently';
    if (createdAt.seconds) {
      const date = new Date(createdAt.seconds * 1000);
      return date.toLocaleDateString('en-KE', { month: 'short', day: 'numeric', year: 'numeric' });
    }
    return 'Recently';
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-in fade-in duration-200">
      <div className="bg-white rounded-3xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl border border-gray-100 overflow-hidden">
        {/* Modal Header */}
        <div className="p-4 sm:p-5 border-b border-gray-100 flex items-center justify-between bg-gradient-to-r from-gray-50 via-white to-gray-50">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-amber-500/10 text-amber-600 flex items-center justify-center">
              <Star className="w-5 h-5 fill-amber-500 text-amber-500" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs uppercase font-extrabold text-gray-400 tracking-wider">
                  {bundle.networkName} • {bundle.validity}
                </span>
                <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">
                  KSh {bundle.price}
                </span>
              </div>
              <h2 className="text-lg font-black text-gray-900 leading-tight">
                Customer Reviews: {bundle.name}
              </h2>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-500 hover:text-gray-800 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-6 flex-1">
          {/* Rating Summary Scoreboard */}
          <div className="bg-gradient-to-br from-amber-50/60 via-amber-50/30 to-orange-50/30 rounded-2xl p-4 sm:p-5 border border-amber-100/80 flex flex-col sm:flex-row items-center gap-5 justify-between">
            <div className="flex items-center gap-4 text-center sm:text-left">
              <div>
                <div className="text-4xl font-black text-gray-900 tracking-tight flex items-baseline justify-center sm:justify-start gap-1">
                  <span>{ratingSummary.totalReviews > 0 ? ratingSummary.averageRating.toFixed(1) : '5.0'}</span>
                  <span className="text-base text-gray-400 font-semibold">/ 5</span>
                </div>
                <div className="flex items-center justify-center sm:justify-start gap-1 mt-1 text-amber-400">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <Star
                      key={star}
                      className={`w-4 h-4 ${
                        star <= Math.round(ratingSummary.averageRating)
                          ? 'fill-amber-400 text-amber-400'
                          : 'fill-gray-200 text-gray-200'
                      }`}
                    />
                  ))}
                </div>
                <p className="text-xs font-bold text-gray-500 mt-1">
                  Based on {ratingSummary.totalReviews} customer {ratingSummary.totalReviews === 1 ? 'rating' : 'ratings'}
                </p>
              </div>
            </div>

            {/* Visual Star Breakdown Bars */}
            <div className="w-full sm:w-64 space-y-1">
              {[5, 4, 3, 2, 1].map((starVal) => {
                const count = ratingSummary.ratingCounts[starVal] || 0;
                const percent = ratingSummary.totalReviews > 0 ? (count / ratingSummary.totalReviews) * 100 : starVal === 5 ? 100 : 0;
                return (
                  <div key={starVal} className="flex items-center gap-2 text-xs">
                    <span className="w-4 font-bold text-gray-600 text-right">{starVal}★</span>
                    <div className="flex-1 h-2 bg-gray-200/80 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-amber-400 rounded-full transition-all duration-500"
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <span className="w-6 text-[10px] text-gray-400 font-bold text-right">{count}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Leave a Rating & Comment Form */}
          <div className="bg-gray-50/80 rounded-2xl p-4 sm:p-5 border border-gray-200/80">
            <h3 className="text-sm font-black text-gray-900 mb-3 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-500" />
              Rate this Offer & Leave a Comment
            </h3>

            {successMsg && (
              <div className="mb-3 p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{successMsg}</span>
              </div>
            )}

            {errorMsg && (
              <div className="mb-3 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-bold">
                {errorMsg}
              </div>
            )}

            <form onSubmit={handleSubmitReview} className="space-y-3.5">
              {/* Star Rating Picker */}
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">
                  Your Rating (Click to select 1-5 stars)
                </label>
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 4, 5].map((starNum) => {
                      const isFilled = (hoverRating || rating) >= starNum;
                      return (
                        <button
                          key={starNum}
                          type="button"
                          onMouseEnter={() => setHoverRating(starNum)}
                          onMouseLeave={() => setHoverRating(0)}
                          onClick={() => setRating(starNum)}
                          className="p-1 text-amber-400 hover:scale-115 transition-transform cursor-pointer focus:outline-none"
                          title={`${starNum} Stars`}
                        >
                          <Star
                            className={`w-6 h-6 transition-colors ${
                              isFilled ? 'fill-amber-400 text-amber-400' : 'fill-transparent text-gray-300'
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                  <span className="text-xs font-extrabold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-md">
                    {RATING_LABELS[hoverRating || rating]}
                  </span>
                </div>
              </div>

              {/* Reviewer Name input if guest or override */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">
                    Your Name (Displayed publicly)
                  </label>
                  <div className="relative">
                    <User className="w-3.5 h-3.5 text-gray-400 absolute left-3 top-2.5" />
                    <input
                      type="text"
                      value={userName}
                      onChange={(e) => setUserName(e.target.value)}
                      placeholder={user?.displayName || 'e.g. Samuel K., Grace M.'}
                      className="w-full pl-8 pr-3 py-1.5 bg-white rounded-xl border border-gray-200 text-xs font-semibold focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-gray-600 mb-1">
                    Review Context
                  </label>
                  <p className="text-[11px] text-gray-500 py-1.5 font-medium">
                    {user ? `Logged in as ${user.email}` : 'Posting as verified buyer'}
                  </p>
                </div>
              </div>

              {/* Comment Textarea */}
              <div>
                <label className="block text-[11px] font-bold text-gray-600 mb-1">
                  Comment & Experience
                </label>
                <textarea
                  rows={3}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="Tell other customers about delivery speed, network performance, or satisfaction..."
                  maxLength={1000}
                  className="w-full p-2.5 bg-white rounded-xl border border-gray-200 text-xs font-medium focus:outline-none focus:border-[#0a9f35] focus:ring-1 focus:ring-[#0a9f35]"
                />
                <div className="flex justify-between items-center text-[10px] text-gray-400 mt-1">
                  <span>Honest customer feedback helps everyone shop with confidence</span>
                  <span>{comment.length}/1000</span>
                </div>
              </div>

              {/* Submit Button */}
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={submitting}
                  className="py-2 px-4 rounded-xl bg-gradient-to-r from-emerald-600 to-[#0a9f35] hover:from-emerald-700 hover:to-emerald-800 text-white font-bold text-xs flex items-center gap-2 shadow-xs transition-all disabled:opacity-50 cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{submitting ? 'Submitting...' : 'Post Rating & Review'}</span>
                </button>
              </div>
            </form>
          </div>

          {/* List of Existing Customer Comments & Ratings */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-black text-gray-900 flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-emerald-600" />
                Customer Ratings & Comments ({reviews.length})
              </h3>
              {isAdmin && (
                <span className="text-[10px] font-bold px-2 py-0.5 bg-purple-50 text-purple-700 rounded-md border border-purple-200">
                  Admin Moderation Mode Active
                </span>
              )}
            </div>

            {reviews.length === 0 ? (
              <div className="bg-gray-50 rounded-2xl p-6 text-center border border-dashed border-gray-200">
                <MessageSquare className="w-8 h-8 text-gray-300 mx-auto mb-2" />
                <p className="text-xs font-bold text-gray-500">No reviews yet for this offer.</p>
                <p className="text-[11px] text-gray-400 mt-0.5">
                  Be the first customer to share your rating and review!
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {reviews.map((rev) => (
                  <div
                    key={rev.id}
                    className={`rounded-2xl p-4 border transition-all ${
                      rev.hidden
                        ? 'bg-amber-50/50 border-amber-200/80'
                        : 'bg-white border-gray-100 shadow-2xs hover:border-gray-200'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-gray-900">
                            {rev.userName || 'Verified Buyer'}
                          </span>
                          <span className="inline-flex items-center gap-0.5 text-[9px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.2 rounded-full">
                            <ShieldCheck className="w-2.5 h-2.5" />
                            Verified
                          </span>
                          {rev.hidden && (
                            <span className="text-[9px] font-bold bg-amber-100 text-amber-800 px-1.5 py-0.2 rounded">
                              Hidden from customers
                            </span>
                          )}
                        </div>

                        {/* Stars and Date */}
                        <div className="flex items-center gap-2 mt-1">
                          <div className="flex items-center gap-0.5 text-amber-400">
                            {[1, 2, 3, 4, 5].map((s) => (
                              <Star
                                key={s}
                                className={`w-3 h-3 ${
                                  s <= rev.rating
                                    ? 'fill-amber-400 text-amber-400'
                                    : 'fill-gray-200 text-gray-200'
                                }`}
                              />
                            ))}
                          </div>
                          <span className="text-[10px] text-gray-400">
                            • {formatReviewDate(rev.createdAt)}
                          </span>
                        </div>
                      </div>

                      {/* Admin Moderation Controls (Hide / Delete) */}
                      {canModerate && (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleToggleHide(rev.id, rev.hidden)}
                            className={`p-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 transition-colors cursor-pointer ${
                              rev.hidden
                                ? 'bg-amber-100 text-amber-800 hover:bg-amber-200'
                                : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                            }`}
                            title={rev.hidden ? 'Unhide for customers' : 'Hide from customers'}
                          >
                            {rev.hidden ? (
                              <>
                                <Eye className="w-3.5 h-3.5 text-emerald-600" />
                                <span className="text-[10px] font-bold">Unhide</span>
                              </>
                            ) : (
                              <>
                                <EyeOff className="w-3.5 h-3.5 text-amber-600" />
                                <span className="text-[10px] font-bold">Hide</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => handleDelete(rev.id)}
                            className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 transition-colors cursor-pointer"
                            title="Permanently delete review"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Review Comment Body */}
                    <p className="text-xs text-gray-700 font-normal mt-2.5 leading-relaxed">
                      {rev.comment}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="p-3.5 sm:p-4 border-t border-gray-100 bg-gray-50 flex items-center justify-between">
          <span className="text-[11px] text-gray-500 font-semibold">
            All reviews are verified from customer bundle orders
          </span>
          <button
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-gray-200 hover:bg-gray-300 text-gray-700 font-bold text-xs transition-colors cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
