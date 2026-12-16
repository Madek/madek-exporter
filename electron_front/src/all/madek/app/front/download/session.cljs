(ns madek.app.front.download.session
  "Client resets when leaving the download view or editing a different URL.
  Step 2 registers its picker reset so this namespace does not depend on it."
  (:require
    [madek.app.front.debug :as debug]
    [madek.app.front.state :as state]
    [madek.app.front.utils :refer [presence]]
    [reagent.core :as reagent]))

(defonce export-urls* (atom #{}))

(defonce url-change-cleared* (atom false))

(defonce reset-step2-view!* (atom (fn [_drop-cache?] nil)))

;; Step 1 hides the previous entity title after a finished download or a new URL.
(defonce hide-entity-line* (reagent/atom false))

(def default-download-form
  {:prefix_meta_key ""
   :prefix_dashes false
   :prefix_initials false
   :recursive false
   :skip_media_files false})

(defn register-step2-reset! [f]
  (reset! reset-step2-view!* f))

(defn- reset-form-fields! []
  (swap! state/client-db assoc-in [:download :download-form] default-download-form))

(defn clean-step-views!
  "Step 2 options and picker chrome after leaving the download view.
  Keeps the prefix catalog for the same entity and keeps Debug history."
  []
  (reset! hide-entity-line* true)
  (reset-form-fields!)
  (@reset-step2-view!* false))

(defn note-submitted-urls!
  "Remember the URLs just sent to step 1 so later edits can detect a change."
  [urls]
  (reset! export-urls* (set (keep presence urls)))
  (reset! url-change-cleared* false)
  (reset! hide-entity-line* false))

(defn on-url-edited!
  "Reset step 2 and Debug once when the field leaves the last submitted URLs.
  Returning to one of those URLs shows the previous Debug rows again."
  [url]
  (let [url (presence url)
        known @export-urls*]
    (cond
      (or (empty? known) (contains? known url))
      (when @url-change-cleared*
        (reset! url-change-cleared* false)
        (reset! hide-entity-line* false)
        (debug/restore-debug-views!))

      (not @url-change-cleared*)
      (do
        (reset! url-change-cleared* true)
        (reset! hide-entity-line* true)
        (reset-form-fields!)
        (@reset-step2-view!* true)
        (debug/reset-debug-views!)))))
