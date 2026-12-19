(ns madek.exporter.server.main-test
  (:require
   [clojure.test :refer [deftest is]]
   [madek.exporter.server.main :as main]))

(deftest startup-output-never-contains-the-password
  (let [options {:port 3000 :password "s3cret-jvm-password"}
        text (main/usage "summary" {:options (main/printable-options options)})]
    (is (not (re-find #"s3cret-jvm-password" text)))
    (is (re-find #":port 3000" text))))
