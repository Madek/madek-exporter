(ns madek.exporter.resolve-entity-url-test
  (:require
   [cheshire.core :as cheshire]
   [clojure.java.io :as io]
   [clojure.string :as string]
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.export.resolve-entity-url :as resolve-entity-url]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils]))

;;; Fixtures captured from medienarchiv.zhdk.ch (trimmed React props).

(def ^:private base "https://medienarchiv.zhdk.ch")

(def ^:private set-uuid "8f29f690-da5f-491d-9b43-d9cefa70c759")
(def ^:private set-uuid-url (str base "/sets/" set-uuid))

(def ^:private set-speaking "festivalarchive_viper_experimental")
(def ^:private set-speaking-url (str base "/sets/" set-speaking))
(def ^:private set-speaking-uuid "bc731f16-047a-4425-bdea-dfe43cad829c")
(def ^:private set-speaking-uuid-url (str base "/sets/" set-speaking-uuid))

(def ^:private entry-speaking "katalog_viper_basel_2003")
(def ^:private entry-speaking-url (str base "/entries/" entry-speaking))
(def ^:private entry-uuid "84a381dc-8566-4a1d-8cf5-418d7cb4ec33")
(def ^:private entry-uuid-url (str base "/entries/" entry-uuid))

(def ^:private media-preview-url
  (str base "/media/571740af-e5ec-4c45-91c5-c934ff696b4b.jpg"))

(def ^:private canonical-base "https://zhdk.medienarchiv.ch")
(def ^:private entry-speaking-canonical-url
  (str canonical-base "/entries/" entry-speaking))

(defn- fixture-html [name]
  (slurp (io/resource (str "madek-html/" name))))

(defn- with-connection [conn-url f]
  (let [prev @state/db]
    (try
      (swap! state/db assoc :connection
             {:url conn-url
              :http-options (utils/options-to-http-options
                             {:api-token "test-token"})})
      (f)
      (finally
        (reset! state/db prev)))))

(defn- with-medienarchiv-connection [f]
  (with-connection base f))

(deftest parse-entity-path-medienarchiv-urls
  (testing "UUID set URL"
    (is (= {:entity-type :set
            :entity-id set-uuid
            :uuid? true
            :entity-segment "sets"}
           (select-keys (resolve-entity-url/parse-entity-path set-uuid-url)
                        [:entity-type :entity-id :uuid? :entity-segment]))))
  (testing "speaking set URL"
    (is (= {:entity-type :set
            :entity-id set-speaking
            :uuid? false
            :entity-segment "sets"}
           (select-keys (resolve-entity-url/parse-entity-path set-speaking-url)
                        [:entity-type :entity-id :uuid? :entity-segment]))))
  (testing "speaking entry URL"
    (is (= {:entity-type :entry
            :entity-id entry-speaking
            :uuid? false
            :entity-segment "entries"}
           (select-keys (resolve-entity-url/parse-entity-path entry-speaking-url)
                        [:entity-type :entity-id :uuid? :entity-segment]))))
  (testing "media preview URL is not a set/entry path"
    (is (nil? (resolve-entity-url/parse-entity-path media-preview-url)))))

(deftest extract-uuid-from-medienarchiv-html-fixtures
  (testing "speaking set reads Collection uuid from React props (no og:url; not child)"
    (let [html (fixture-html "sets-festivalarchive_viper_experimental.html")]
      (is (= set-speaking-uuid
             (resolve-entity-url/extract-entity-uuid-from-html html :set)))
      (is (nil? (re-find #"property=\"og:url\"" html))
          "Madek Collections do not emit Open Graph og:url")
      (is (re-find (re-pattern set-uuid) html)
          "fixture still contains the child set uuid used as a distractor")))
  (testing "UUID set page reads Collection uuid from React props"
    (is (= set-uuid
           (resolve-entity-url/extract-entity-uuid-from-html
            (fixture-html "sets-8f29f690-da5f-491d-9b43-d9cefa70c759.html")
            :set))))
  (testing "speaking entry reads MediaEntry uuid from og:url"
    (let [html (fixture-html "entries-katalog_viper_basel_2003.html")]
      (is (= entry-uuid
             (resolve-entity-url/extract-entity-uuid-from-html html :entry)))
      (is (re-find #"og:url" html))
      (is (re-find #"571740af-e5ec-4c45-91c5-c934ff696b4b" html)
          "entry page references the media preview image id")))
  (testing "og:url content attribute order (content before property)"
    (is (= entry-uuid
           (resolve-entity-url/extract-entity-uuid-from-html
            (str "<meta content=\"" entry-uuid-url "\" property=\"og:url\">")
            :entry))))
  (testing "og:url is ignored for sets even if present in HTML"
    (is (= set-speaking-uuid
           (resolve-entity-url/extract-entity-uuid-from-html
            (str "<meta property=\"og:url\" content=\"" set-speaking-uuid-url "\">"
                 "<div data-react-class=\"UI.Views.CollectionShow\" "
                 "data-react-props=\"{&quot;get&quot;:{&quot;type&quot;:&quot;Collection&quot;,"
                 "&quot;title&quot;:&quot;x&quot;,&quot;uuid&quot;:&quot;" set-speaking-uuid
                 "&quot;}}\"></div>")
            :set))))
  (testing "React props remain a fallback when og:url is missing on entries"
    (is (= entry-uuid
           (resolve-entity-url/extract-entity-uuid-from-html
            (str "<div data-react-class=\"UI.Views.MediaEntryShow\" "
                 "data-react-props=\"{&quot;get&quot;:{&quot;type&quot;:&quot;MediaEntry&quot;,"
                 "&quot;uuid&quot;:&quot;" entry-uuid "&quot;}}\"></div>")
            :entry)))))

(defn- not-found []
  {:status 404 :headers {} :body "{\"message\":\"not found\"}"})

(defn- custom-url-ok [slug uuid entity-type]
  {:status 200
   :headers {}
   :body (cheshire/generate-string
          (cond-> {:id slug :is_primary true}
            (= entity-type :entry) (assoc :media_entry_id uuid :collection_id nil)
            (= entity-type :set) (assoc :collection_id uuid :media_entry_id nil)))})

(deftest resolve-url-medienarchiv-cases
  (with-medienarchiv-connection
    (fn []
      (testing "UUID set URL is returned as-is (no HTML fetch)"
        (is (= {:url set-uuid-url
                :uuid-url set-uuid-url
                :entity-id set-uuid
                :entity-type :set
                :speaking false}
               (resolve-entity-url/resolve-url set-uuid-url))))

      (testing "speaking set URL resolves via API custom_urls (no og:url on sets)"
        (with-redefs [request-log/http-get
                      (fn [url opts]
                        (is (false? (:follow-redirects opts)))
                        (cond
                          (string/includes? url "/api-v2/custom_urls/")
                          (custom-url-ok set-speaking set-speaking-uuid :set)

                          :else
                          (throw (ex-info "unexpected url" {:url url}))))]
          (is (= {:url set-speaking-url
                  :uuid-url set-speaking-uuid-url
                  :entity-id set-speaking-uuid
                  :entity-type :set
                  :speaking true}
                 (resolve-entity-url/resolve-url set-speaking-url)))))

      (testing "speaking set falls back to CollectionShow React props when API misses"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (cond
                          (string/includes? url "/api-v2/custom_urls/")
                          (not-found)

                          (string/includes? url (str "/api/collections/" set-speaking))
                          (not-found)

                          (= url set-speaking-url)
                          {:status 200
                           :body (fixture-html
                                  "sets-festivalarchive_viper_experimental.html")}

                          :else
                          (throw (ex-info "unexpected url" {:url url}))))]
          (is (= set-speaking-uuid
                 (:entity-id (resolve-entity-url/resolve-url set-speaking-url))))))

      (testing "speaking entry URL resolves via API custom_urls"
        (with-redefs [request-log/http-get
                      (fn [url opts]
                        (is (false? (:follow-redirects opts)))
                        (cond
                          (string/includes? url "/api-v2/custom_urls/")
                          (custom-url-ok entry-speaking entry-uuid :entry)

                          :else
                          (throw (ex-info "unexpected url" {:url url}))))]
          (is (= {:url entry-speaking-url
                  :uuid-url entry-uuid-url
                  :entity-id entry-uuid
                  :entity-type :entry
                  :speaking true}
                 (resolve-entity-url/resolve-url entry-speaking-url)))))

      (testing "v2 I/O error still tries v1 entity endpoint before HTML"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (cond
                          (string/includes? url "/api-v2/custom_urls/")
                          (throw (java.io.IOException. "connection reset"))

                          (string/includes? url (str "/api/media-entries/" entry-speaking))
                          {:status 200
                           :body (cheshire/generate-string {:id entry-uuid})}

                          :else
                          (throw (ex-info "unexpected url" {:url url}))))]
          (is (= entry-uuid
                 (:entity-id (resolve-entity-url/resolve-url entry-speaking-url))))))

      (testing "speaking entry falls back to HTML og:url when API misses"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (cond
                          (string/includes? url "/api-v2/custom_urls/")
                          (not-found)

                          (string/includes? url (str "/api/media-entries/" entry-speaking))
                          (not-found)

                          (= url entry-speaking-url)
                          {:status 200
                           :body (fixture-html
                                  "entries-katalog_viper_basel_2003.html")}

                          :else
                          (throw (ex-info "unexpected url" {:url url}))))]
          (is (= {:url entry-speaking-url
                  :uuid-url entry-uuid-url
                  :entity-id entry-uuid
                  :entity-type :entry
                  :speaking true}
                 (resolve-entity-url/resolve-url entry-speaking-url)))))

      (testing "API fallback via /api/media-entries/:slug when custom_urls misses"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (cond
                          (string/includes? url "/api-v2/custom_urls/")
                          (not-found)

                          (string/includes? url (str "/api/media-entries/" entry-speaking))
                          {:status 200
                           :headers {}
                           :body (cheshire/generate-string {:id entry-uuid})}

                          :else
                          (throw (ex-info "unexpected url" {:url url}))))]
          (is (= entry-uuid
                 (:entity-id (resolve-entity-url/resolve-url entry-speaking-url))))))

      (testing "Cloudflare on HTML and API reports VPN hint"
        (with-redefs [request-log/http-get
                      (fn [_url _opts]
                        {:status 403
                         :headers {"Server" "cloudflare"}
                         :body "<title>Attention Required! | Cloudflare</title>"})]
          (is (thrown-with-msg?
               clojure.lang.ExceptionInfo
               #"blocked.*VPN"
               (resolve-entity-url/resolve-url entry-speaking-url)))))

      (testing "canonical host alias is accepted when connected via short host"
        (with-redefs [request-log/http-get
                      (fn [url _opts]
                        (is (string/includes? url "/api-v2/custom_urls/"))
                        (custom-url-ok entry-speaking entry-uuid :entry))]
          (is (= entry-uuid
                 (:entity-id
                  (resolve-entity-url/resolve-url entry-speaking-canonical-url))))))

      (testing "media preview URL is rejected"
        (is (thrown-with-msg?
             clojure.lang.ExceptionInfo
             #"sets/… or /entries"
             (resolve-entity-url/resolve-url media-preview-url)))))))
