(ns madek.exporter.export.meta-data-schema
  (:require
   [cheshire.core :as cheshire]
   [clojure.java.io :as io]
   [json-roa.client.core :as roa]
   [logbug.catcher :as catcher]
   [logbug.debug :as debug :refer [I> I>>]]
   [logbug.thrown :as thrown]
   [madek.exporter.export.control :as control]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.state :as state]
   [madek.exporter.utils :refer [deep-merge]])

  (:import
   [java.io File]))

(defn meta-keys [vocabulary]
  (->> (-> vocabulary
           (roa/relation :meta-keys)
           (roa/get {})
           roa/coll-seq)
       (map #(roa/get % {}))
       (map roa/data)
       (sort-by :position)))

(defn vocablulary-with-meta-keys [vocabulary]
  (assoc (roa/data vocabulary)
         :meta-keys (meta-keys vocabulary)))

(defn meta-data-schema_unmemoized []
  {:vocabularies
   (->> (-> (request-log/get-root (state/connection-entry-point)
                                  :default-conn-opts (state/connection-http-options))
            (roa/relation :vocabularies)
            (roa/get {})
            roa/coll-seq)
        (map #(roa/get % {}))
        (map vocablulary-with-meta-keys)
        (sort-by :position))})

(def meta-data-schema (memoize meta-data-schema_unmemoized))

(defn reset-cache!
  "Drop memoized schema (each download should log schema HTTP again)."
  []
  (alter-var-root #'meta-data-schema (constantly (memoize meta-data-schema_unmemoized))))

(defn download [target-dir]
  (let [path (str target-dir File/separator "meta-data_schema.json")
        _ (control/ensure-not-cancelled!)
        schema (meta-data-schema)
        content (cheshire/generate-string schema {:pretty true})]
    (control/run-if-current!
     (fn []
       (io/make-parents path)
       (spit path content)))))

;### Debug ####################################################################
;(debug/re-apply-last-argument #'meta-data-schema_unmemoized)
;(debug/re-apply-last-argument #'download)
;(debug/debug-ns *ns*)

